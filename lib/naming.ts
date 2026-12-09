import type * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Names of the resources the stacks create.
 *
 * One convention, so a resource is found by typing the project and the
 * environment, and no name repeats the stack name, the resource type, or a
 * generated suffix:
 *
 * - flat names: `afxm-llm-gateway-<envName>` for the one resource of its kind
 *   (cluster, service, task family, load balancer, target group, database,
 *   dashboard), and `afxm-llm-gateway-<envName>-<role>` where there are
 *   several (security groups, IAM roles, alarms, scaling policies);
 * - path names: `afxm-llm-gateway/<envName>/<name>` for secrets, and the same
 *   with a leading slash for SSM parameters and log groups.
 *
 * Lowercase letters, digits, and hyphens only. `envName` is at most 15
 * characters (lib/config.ts), so the longest flat name without a role is 32
 * characters, the limit of a load balancer and a target group name.
 */
export const PROJECT = 'afxm-llm-gateway';

/** `afxm-llm-gateway-<envName>` or `afxm-llm-gateway-<envName>-<role>`. */
export function resourceName(envName: string, role?: string): string {
  return role ? `${PROJECT}-${envName}-${role}` : `${PROJECT}-${envName}`;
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
