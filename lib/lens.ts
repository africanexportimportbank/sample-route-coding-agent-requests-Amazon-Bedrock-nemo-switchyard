import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import type { LensConfig } from './config';
import {
  discoveryNamespace,
  nameSecurityGroup,
  pathName,
  resourceName,
  SERVICE_NAMES,
  serviceLogGroupName,
  taskFamily,
} from './naming';

/** Lens listens here, and the load balancer's Lens listener uses the same port. */
export const LENS_PORT = 4318;
/**
 * Paths Lens calls on the gateway with its model key, beyond the model APIs
 * every allowed source reaches. With the source condition a listener rule
 * holds five values at most.
 */
export const LENS_MODEL_PATHS = ['/model_group/info', '/chat/completions', '/embeddings'];
/** Agent traces and log events (prompts and replies). Forwarded only with lensStoreContent=true. */
export const LENS_TRACE_PATHS = ['/v1/traces', '/v1/logs'];
/** Daily snapshots of the ClickHouse volume kept. */
export const LENS_SNAPSHOTS_KEPT = 7;
/** Where the instance mounts the data volume, and what the ClickHouse container gets as /var/lib/clickhouse. */
const DATA_DIRECTORY = '/var/lib/lens-clickhouse';
/** The data volume as the instance names it. */
const DATA_DEVICE = '/dev/xvdf';
/** Memory of the two containers, in MiB: what the Lens Compose file gives them. */
const CLICKHOUSE_MEMORY_MIB = 4096;
const LENS_MEMORY_MIB = 2048;
const LENS_TMP_MIB = 1024;
/** The uid and gid of ClickHouse in its image. */
const CLICKHOUSE_UID = 101;
/** ClickHouse's HTTP port: the one Lens calls. Its other ports stay inside its task. */
export const CLICKHOUSE_PORT = 8123;

export interface GatewayLensProps {
  readonly vpc: ec2.IVpc;
  /** Private subnets of the tasks. Lens runs in the first one: its volume lives in one zone. */
  readonly taskSubnets: ec2.SubnetSelection;
  readonly envName: string;
  readonly lens: LensConfig;
  /** The gateway's cluster; the Lens instance joins it. */
  readonly cluster: ecs.ICluster;
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  /** The gateway's main listener: gets the rules for Lens's model calls and for agent traces. */
  readonly listener: elbv2.ApplicationListener;
  /** The gateway's target group, for those rules. */
  readonly gatewayTargetGroup: elbv2.IApplicationTargetGroup;
  /** The gateway tasks: the only source of the Lens listener. */
  readonly gatewayTasks: ec2.IConnectable;
  /** Certificate of the gateway listener. Unset with plain HTTP. */
  readonly certificate?: acm.ICertificate;
  /** Name the gateway calls the load balancer by: the domain name with HTTPS, else its DNS name. */
  readonly loadBalancerHost: string;
  /** Address people open: Lens has none of its own. */
  readonly uiUrl: string;
  readonly lensImage: ecs.ContainerImage;
  readonly clickhouseImage: ecs.ContainerImage;
  readonly encryptionKey: kms.IKey;
  readonly logRetention: logs.RetentionDays;
}

/**
 * LiteLLM Lens: the Lens service and its ClickHouse, as two Amazon ECS
 * services (`llm-lens` and `llm-clickhouse`, one task each) on one EC2
 * instance of the gateway's cluster. Each task has its own network interface
 * and security group; with the instance's own that is three interfaces, the
 * most the smallest allowed instance types carry.
 *
 * Why an instance and not Fargate: ClickHouse needs a disk that outlives the
 * task. A Fargate task gets either a volume that is deleted with it (ECS
 * managed EBS) or EFS, which ClickHouse does not support for its tables. The
 * instance has an encrypted EBS volume that stays when the instance goes, with
 * a daily snapshot. Lens's analysis sandbox also needs kernel features
 * (Landlock, seccomp) that an instance offers and Fargate does not promise.
 *
 * Nothing here has a public address, and nothing is reachable from a client:
 *
 *   browser -> load balancer :443 -> gateway /ui/lens, /lens/*     (the Admin UI rule)
 *   gateway -> load balancer :4318 -> Lens                         (gateway tasks only)
 *   Lens    -> load balancer :443 -> gateway model APIs            (with Lens's own limited key)
 *   Lens    -> ClickHouse :8123 by its service-discovery name      (the Lens task only)
 *
 * The four secrets are generated in Secrets Manager and never pass through the
 * template. Agent traces reach Lens only with `lensStoreContent=true`: the
 * load balancer does not forward `/v1/traces` and `/v1/logs` without it, and
 * the gateway refuses them (`LENS_STORE_CONTENT`).
 */
export class GatewayLens extends Construct {
  /** Shared by the gateway and Lens. */
  public readonly serviceTokenSecret: secretsmanager.Secret;
  public readonly gatewaySecret: secretsmanager.Secret;
  /** Lens only. */
  public readonly adminTokenSecret: secretsmanager.Secret;
  public readonly clickhousePasswordSecret: secretsmanager.Secret;
  public readonly instance: ec2.Instance;
  /** The Lens service (`llm-lens`) and its task definition. */
  public readonly service: ecs.Ec2Service;
  public readonly taskDefinition: ecs.Ec2TaskDefinition;
  /** The ClickHouse service (`llm-clickhouse`) and its task definition. */
  public readonly clickhouseService: ecs.Ec2Service;
  public readonly clickhouseTaskDefinition: ecs.Ec2TaskDefinition;
  public readonly clickhouseLogGroup: logs.LogGroup;
  /** Name Lens finds ClickHouse by. */
  public readonly clickhouseHost: string;
  public readonly instanceRole: iam.Role;
  public readonly snapshotRole: iam.Role;
  public readonly logGroup: logs.LogGroup;
  /** Address the gateway calls Lens at (`LITELLM_LENS_URL`). */
  public readonly url: string;

  constructor(scope: Construct, id: string, props: GatewayLensProps) {
    super(scope, id);
    const { envName, lens } = props;
    const stack = cdk.Stack.of(this);
    const name = (role: string) => resourceName(envName, role);

    // --- secrets ------------------------------------------------------------------
    // 64 letters and digits each: Lens wants at least 32 characters for the two
    // it shares with the gateway.
    const secret = (secretId: string, secretName: string, description: string) =>
      new secretsmanager.Secret(this, secretId, {
        secretName: pathName(envName, `lens/${secretName}`),
        description,
        encryptionKey: props.encryptionKey,
        generateSecretString: { excludePunctuation: true, passwordLength: 64 },
      });
    this.serviceTokenSecret = secret(
      'ServiceToken',
      'service-token',
      'LITELLM_LENS_SERVICE_TOKEN: the gateway authenticates to Lens with it',
    );
    this.gatewaySecret = secret(
      'GatewaySecret',
      'gateway-secret',
      'LENS_GATEWAY_SECRET: signs the user identity the gateway sends to Lens',
    );
    this.adminTokenSecret = secret(
      'AdminToken',
      'admin-token',
      'LENS_ADMIN_TOKEN: administrator of Lens itself; people sign in through the gateway instead',
    );
    this.clickhousePasswordSecret = secret(
      'ClickHousePassword',
      'clickhouse-password',
      'Password of the ClickHouse user lens',
    );

    const logGroup = (logId: string, service: 'llm-lens' | 'llm-clickhouse') =>
      new logs.LogGroup(this, logId, {
        logGroupName: serviceLogGroupName(envName, service),
        retention: props.logRetention,
        encryptionKey: props.encryptionKey,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    this.logGroup = logGroup('Logs', SERVICE_NAMES.lens);
    this.clickhouseLogGroup = logGroup('ClickHouseLogs', SERVICE_NAMES.clickhouse);

    // --- the instance -------------------------------------------------------------
    const subnet = props.vpc.selectSubnets(props.taskSubnets).subnets[0];
    const instanceRole = (this.instanceRole = new iam.Role(this, 'InstanceRole', {
      roleName: name('lens-instance'),
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Lens instance: the ECS agent and Systems Manager, nothing else',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonEC2ContainerServiceforEC2Role',
        ),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    }));
    const instanceGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc: props.vpc,
      allowAllOutbound: true,
    });
    nameSecurityGroup(
      instanceGroup,
      name('lens-instance'),
      'Lens instance: no inbound; outbound for the ECS agent and image pulls',
    );
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euo pipefail',
      `echo "ECS_CLUSTER=${props.cluster.clusterName}" >> /etc/ecs/ecs.config`,
      // The data volume: formatted once, mounted by its UUID on every boot.
      `device=$(readlink -f ${DATA_DEVICE})`,
      'blkid "$device" >/dev/null 2>&1 || mkfs.xfs "$device"',
      `mkdir -p ${DATA_DIRECTORY}`,
      `grep -q " ${DATA_DIRECTORY} " /etc/fstab || echo "UUID=$(blkid -s UUID -o value "$device") ${DATA_DIRECTORY} xfs defaults,nofail 0 2" >> /etc/fstab`,
      'mount -a',
      `chown ${CLICKHOUSE_UID}:${CLICKHOUSE_UID} ${DATA_DIRECTORY}`,
    );
    const volume = (gib: number, snapshotId?: string) =>
      ec2.BlockDeviceVolume.ebs(gib, {
        volumeType: ec2.EbsDeviceVolumeType.GP3,
        encrypted: true,
        kmsKey: props.encryptionKey,
        ...(snapshotId ? { snapshotId } : {}),
      });
    this.instance = new ec2.Instance(this, 'Instance', {
      instanceName: name('lens'),
      vpc: props.vpc,
      vpcSubnets: { subnets: [subnet] },
      instanceType: new ec2.InstanceType(lens.instanceType),
      // Pinned: a new image replaces the instance, so it changes only on purpose.
      machineImage: ec2.MachineImage.genericLinux({ [stack.region]: lens.amiId }),
      role: instanceRole,
      securityGroup: instanceGroup,
      requireImdsv2: true,
      // Stopping it takes Lens down and its volume out of use: never by accident.
      disableApiTermination: true,
      detailedMonitoring: true,
      userData,
      userDataCausesReplacement: false,
      blockDevices: [
        { deviceName: '/dev/xvda', volume: volume(30) },
        {
          deviceName: DATA_DEVICE,
          volume: {
            ...volume(lens.dataVolumeGb, lens.dataSnapshotId),
            // The data stays when the instance is replaced or the stack is deleted.
            ebsDevice: {
              ...volume(lens.dataVolumeGb, lens.dataSnapshotId).ebsDevice,
              deleteOnTermination: false,
            },
          },
        },
      ],
    });
    // The volumes carry the instance's tags, so the snapshot policy finds the data volume.
    (this.instance.node.defaultChild as ec2.CfnInstance).propagateTagsToVolumeOnCreation = true;
    const backupTag = name('lens');
    cdk.Tags.of(this.instance).add('afxm-llm-gateway:backup', backupTag);

    // --- daily snapshots ------------------------------------------------------------
    const snapshotRole = (this.snapshotRole = new iam.Role(this, 'SnapshotRole', {
      roleName: name('lens-snapshots'),
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
      description: 'Amazon Data Lifecycle Manager: daily snapshots of the Lens volumes',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSDataLifecycleManagerServiceRole',
        ),
      ],
    }));
    props.encryptionKey.grant(
      snapshotRole,
      'kms:CreateGrant',
      'kms:Decrypt',
      'kms:DescribeKey',
      'kms:GenerateDataKeyWithoutPlaintext',
      'kms:ReEncryptFrom',
      'kms:ReEncryptTo',
    );
    new dlm.CfnLifecyclePolicy(this, 'Snapshots', {
      // Letters, digits, spaces, hyphens, and underscores only.
      description: `afxm-llm-gateway ${envName} daily snapshots of the Lens volumes`,
      state: 'ENABLED',
      executionRoleArn: snapshotRole.roleArn,
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'afxm-llm-gateway:backup', value: backupTag }],
        schedules: [
          {
            name: 'daily',
            copyTags: true,
            createRule: { interval: 24, intervalUnit: 'HOURS', times: ['01:00'] },
            retainRule: { count: LENS_SNAPSHOTS_KEPT },
          },
        ],
      },
    });

    // --- the two tasks ------------------------------------------------------------
    // The gateway's cluster, described as one that has an instance: the Lens
    // instance joins it by name at boot, not through a capacity provider.
    const cluster = ecs.Cluster.fromClusterAttributes(this, 'Cluster', {
      clusterName: props.cluster.clusterName,
      clusterArn: props.cluster.clusterArn,
      vpc: props.vpc,
      securityGroups: [],
      hasEc2Capacity: true,
    });
    const task = (taskId: string, service: 'llm-lens' | 'llm-clickhouse', role: string) => {
      const definition = new ecs.Ec2TaskDefinition(this, taskId, {
        family: taskFamily(envName, service),
        networkMode: ecs.NetworkMode.AWS_VPC,
      });
      (definition.obtainExecutionRole().node.defaultChild as iam.CfnRole).roleName = name(
        `${role}-execution`,
      );
      (definition.taskRole.node.defaultChild as iam.CfnRole).roleName = name(`${role}-task`);
      return definition;
    };
    const group = (groupId: string, role: string, description: string) => {
      const created = new ec2.SecurityGroup(this, groupId, {
        vpc: props.vpc,
        allowAllOutbound: true,
      });
      nameSecurityGroup(created, name(role), description);
      return created;
    };
    // One task on one instance with one volume: the old task stops before the new one starts.
    const single = {
      cluster,
      desiredCount: 1,
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      vpcSubnets: { subnets: [subnet] },
      circuitBreaker: { enable: true, rollback: true },
    };

    // ClickHouse: the data volume, and one port for Lens.
    const clickhouseTask = (this.clickhouseTaskDefinition = task(
      'ClickHouseTask',
      SERVICE_NAMES.clickhouse,
      'clickhouse',
    ));
    clickhouseTask.addVolume({ name: 'clickhouse-data', host: { sourcePath: DATA_DIRECTORY } });
    const password = ecs.Secret.fromSecretsManager(this.clickhousePasswordSecret);
    const clickhouse = clickhouseTask.addContainer(SERVICE_NAMES.clickhouse, {
      containerName: SERVICE_NAMES.clickhouse,
      image: props.clickhouseImage,
      memoryLimitMiB: CLICKHOUSE_MEMORY_MIB,
      essential: true,
      environment: {
        CLICKHOUSE_USER: 'lens',
        CLICKHOUSE_DB: 'lens',
        CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: '1',
      },
      secrets: { CLICKHOUSE_PASSWORD: password },
      portMappings: [{ containerPort: CLICKHOUSE_PORT }],
      ulimits: [{ name: ecs.UlimitName.NOFILE, softLimit: 262144, hardLimit: 262144 }],
      healthCheck: {
        command: [
          'CMD-SHELL',
          'clickhouse-client --host 127.0.0.1 --user lens --password "$CLICKHOUSE_PASSWORD" --query "SELECT 1" >/dev/null',
        ],
        // Amazon ECS allows at most 10 retries: 10 x 12 s is the same two minutes.
        interval: cdk.Duration.seconds(12),
        timeout: cdk.Duration.seconds(5),
        retries: 10,
        startPeriod: cdk.Duration.seconds(60),
      },
      logging: ecs.LogDrivers.awsLogs({
        logGroup: this.clickhouseLogGroup,
        streamPrefix: SERVICE_NAMES.clickhouse,
      }),
    });
    clickhouse.addMountPoints({
      sourceVolume: 'clickhouse-data',
      containerPath: '/var/lib/clickhouse',
      readOnly: false,
    });
    const clickhouseGroup = group(
      'ClickHouseSecurityGroup',
      'clickhouse',
      `ClickHouse: port ${CLICKHOUSE_PORT} from Lens only`,
    );
    const taskGroup = group(
      'TaskSecurityGroup',
      'lens',
      `Lens: port ${LENS_PORT} from the load balancer`,
    );
    clickhouseGroup.addIngressRule(taskGroup, ec2.Port.tcp(CLICKHOUSE_PORT), 'Lens');
    // Lens finds ClickHouse by name: a private DNS namespace of this VPC, with
    // one A record that follows the ClickHouse task.
    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'Namespace', {
      name: discoveryNamespace(envName),
      vpc: props.vpc,
      description: `afxm-llm-gateway ${envName}: names the services find each other by`,
    });
    this.clickhouseHost = `${SERVICE_NAMES.clickhouse}.${namespace.namespaceName}`;
    this.clickhouseService = new ecs.Ec2Service(this, 'ClickHouseService', {
      ...single,
      serviceName: SERVICE_NAMES.clickhouse,
      taskDefinition: clickhouseTask,
      securityGroups: [clickhouseGroup],
      cloudMapOptions: {
        cloudMapNamespace: namespace,
        name: SERVICE_NAMES.clickhouse,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: cdk.Duration.seconds(10),
      },
    });
    // No task before the instance has joined the cluster.
    this.clickhouseService.node.addDependency(this.instance);

    // Lens, with the settings of the Lens Compose file: read-only file system,
    // a bounded /tmp, no Linux capability.
    const taskDefinition = (this.taskDefinition = task('Task', SERVICE_NAMES.lens, 'lens'));
    const linuxParameters = new ecs.LinuxParameters(this, 'LensLinuxParameters');
    linuxParameters.dropCapabilities(ecs.Capability.ALL);
    linuxParameters.addTmpfs({
      containerPath: '/tmp',
      size: LENS_TMP_MIB,
      mountOptions: [
        ecs.TmpfsMountOption.RW,
        ecs.TmpfsMountOption.NOEXEC,
        ecs.TmpfsMountOption.NOSUID,
      ],
    });
    taskDefinition.addContainer(SERVICE_NAMES.lens, {
      containerName: SERVICE_NAMES.lens,
      image: props.lensImage,
      memoryLimitMiB: LENS_MEMORY_MIB,
      essential: true,
      readonlyRootFilesystem: true,
      linuxParameters,
      // Lens exits while ClickHouse does not answer (a restart of ClickHouse, or
      // a name not yet published). The container starts again in the same task,
      // so that the wait is not counted as a failed deployment.
      enableRestartPolicy: true,
      restartAttemptPeriod: cdk.Duration.seconds(60),
      environment: {
        LENS_MODE: 'standalone',
        LENS_PUBLIC_URL: props.uiUrl,
        LENS_GATEWAY_PUBLIC_URL: props.uiUrl,
        LENS_SIGN_IN_LINK: 'false',
        CLICKHOUSE_HOST: this.clickhouseHost,
        CLICKHOUSE_USER: 'lens',
        CLICKHOUSE_DATABASE: 'lens',
        AGENT_TRACING_RETENTION_DAYS: String(lens.retentionDays),
      },
      secrets: {
        CLICKHOUSE_PASSWORD: password,
        LENS_ADMIN_TOKEN: ecs.Secret.fromSecretsManager(this.adminTokenSecret),
        LITELLM_LENS_SERVICE_TOKEN: ecs.Secret.fromSecretsManager(this.serviceTokenSecret),
        LENS_GATEWAY_SECRET: ecs.Secret.fromSecretsManager(this.gatewaySecret),
      },
      portMappings: [{ containerPort: LENS_PORT }],
      healthCheck: {
        command: [
          'CMD',
          '/usr/local/bin/node',
          '-e',
          `fetch('http://127.0.0.1:${LENS_PORT}/health/live').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))`,
        ],
        interval: cdk.Duration.seconds(15),
        timeout: cdk.Duration.seconds(5),
        retries: 5,
        startPeriod: cdk.Duration.seconds(120),
      },
      logging: ecs.LogDrivers.awsLogs({
        logGroup: this.logGroup,
        streamPrefix: SERVICE_NAMES.lens,
      }),
    });
    this.service = new ecs.Ec2Service(this, 'Service', {
      ...single,
      serviceName: SERVICE_NAMES.lens,
      taskDefinition,
      securityGroups: [taskGroup],
      healthCheckGracePeriod: cdk.Duration.seconds(300),
    });
    // Lens starts once ClickHouse runs and has its name.
    this.service.node.addDependency(this.clickhouseService);

    // --- gateway -> Lens, through the load balancer -----------------------------------
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      targetGroupName: name('lens'),
      vpc: props.vpc,
      port: LENS_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [
        this.service.loadBalancerTarget({
          containerName: SERVICE_NAMES.lens,
          containerPort: LENS_PORT,
        }),
      ],
      healthCheck: {
        path: '/health/ready',
        interval: cdk.Duration.seconds(15),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
      deregistrationDelay: cdk.Duration.seconds(10),
    });
    new elbv2.ApplicationListener(this, 'Listener', {
      loadBalancer: props.loadBalancer,
      port: LENS_PORT,
      protocol: props.certificate
        ? elbv2.ApplicationProtocol.HTTPS
        : elbv2.ApplicationProtocol.HTTP,
      ...(props.certificate ? { certificates: [props.certificate] } : {}),
      // No 0.0.0.0/0: the gateway tasks are the only source.
      open: false,
      defaultAction: elbv2.ListenerAction.forward([targetGroup]),
    });
    props.loadBalancer.connections.allowFrom(
      props.gatewayTasks,
      ec2.Port.tcp(LENS_PORT),
      'Gateway tasks to Lens',
    );
    props.loadBalancer.connections.allowTo(taskGroup, ec2.Port.tcp(LENS_PORT), 'Lens');
    this.url = `${props.certificate ? 'https' : 'http'}://${props.loadBalancerHost}:${LENS_PORT}`;

    // --- Lens -> gateway models, through the load balancer ------------------------------
    // Lens calls the gateway at PROXY_BASE_URL with the key the gateway made for
    // it. The model APIs are forwarded for every source the security group
    // admits; these three paths are forwarded for sources inside the VPC only.
    props.loadBalancer.connections.allowFrom(
      taskGroup,
      ec2.Port.tcp(props.certificate ? 443 : 80),
      'Lens to the gateway models',
    );
    props.listener.addAction('LensModelPaths', {
      priority: 13,
      conditions: [
        elbv2.ListenerCondition.sourceIps([props.vpc.vpcCidrBlock]),
        elbv2.ListenerCondition.pathPatterns(LENS_MODEL_PATHS),
      ],
      action: elbv2.ListenerAction.forward([props.gatewayTargetGroup]),
    });
    if (lens.storeContent) {
      props.listener.addAction('LensTracePaths', {
        priority: 14,
        conditions: [elbv2.ListenerCondition.pathPatterns(LENS_TRACE_PATHS)],
        action: elbv2.ListenerAction.forward([props.gatewayTargetGroup]),
      });
    }
  }
}
