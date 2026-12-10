import type * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Names of the resources the stacks create.
 *
 * One convention, so a resource is found by typing the project and the
 * environment, and no name repeats the stack name, the resource type, or a
 * generated suffix:
 *
 * - flat names: `afxm-llm-gateway-<envName>` for the one resource of its kind
 *   (cluster, load balancer, target group, database, dashboard), and
 *   `afxm-llm-gateway-<envName>-<role>` where there are several (security
 *   groups, IAM roles, alarms, scaling policies);
 * - path names: `afxm-llm-gateway/<envName>/<name>` for secrets, and the same
 *   with a leading slash for SSM parameters and log groups;
 * - the three Amazon ECS services: exactly `llm-gateway`, `llm-lens`, and
 *   `llm-clickhouse` (SERVICE_NAMES), with no project, environment, or
 *   generated part. A service name is unique in its cluster, and the cluster
 *   carries the environment. Each service's container has the same name. What
 *   belongs to a service but is named in the whole account carries the
 *   environment too: the task family `<service>-<envName>`, the log group
 *   `/afxm-llm-gateway/<envName>/<service>`, and the service-discovery name
 *   `<service>.<envName>.afxm-llm-gateway.internal`.
 *
 * A fixed name stops CloudFormation from replacing the resource in place: an
 * update that needs a new service (see RUNBOOK.md, "Replacing an ECS service")
 * fails until the name changes.
 *
 * Lowercase letters, digits, and hyphens only. `envName` is at most 15
 * characters (lib/config.ts), so the longest flat name without a role is 32
 * characters, the limit of a load balancer and a target group name.
 */
const PROJECT = 'afxm-llm-gateway';

/** `afxm-llm-gateway-<envName>` or `afxm-llm-gateway-<envName>-<role>`. */
export function resourceName(envName: string, role?: string): string {
  return role ? `${PROJECT}-${envName}-${role}` : `${PROJECT}-${envName}`;
}

/** The Amazon ECS services, and their containers, by their exact names. */
export const SERVICE_NAMES = {
  gateway: 'llm-gateway',
  lens: 'llm-lens',
  clickhouse: 'llm-clickhouse',
} as const;
export type ServiceName = (typeof SERVICE_NAMES)[keyof typeof SERVICE_NAMES];

/** Task family of a service: `<service>-<envName>`. A family is named in the whole account. */
export function taskFamily(envName: string, service: ServiceName): string {
  return `${service}-${envName}`;
}

/** Log group of a service: `/afxm-llm-gateway/<envName>/<service>`. */
export function serviceLogGroupName(envName: string, service: ServiceName): string {
  return `/${pathName(envName, service)}`;
}

/** Private DNS namespace the services of one environment find each other in. */
export function discoveryNamespace(envName: string): string {
  return `${envName}.${PROJECT}.internal`;
}

/** `afxm-llm-gateway/<envName>/<name>`: a secret. Prefix a slash for a parameter or a log group. */
export function pathName(envName: string, name: string): string {
  return `${PROJECT}/${envName}/${name}`;
}

/** Give a security group a name and a description; the constructs that create it offer neither. */
export function nameSecurityGroup(
  group: ec2.ISecurityGroup,
  name: string,
  description: string,
): void {
  const resource = group.node.defaultChild as ec2.CfnSecurityGroup;
  resource.groupName = name;
  resource.groupDescription = description;
}
