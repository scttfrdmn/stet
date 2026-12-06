/**
 * In-memory stand-ins for the S3, ECS and EC2 clients, installed by spying on
 * each client's `send`. Lets Session.run be tested end to end without AWS.
 */
import { vi } from 'vitest'
import { S3Client } from '@aws-sdk/client-s3'
import { ECSClient } from '@aws-sdk/client-ecs'
import { EC2Client } from '@aws-sdk/client-ec2'
import { ServiceQuotasClient } from '@aws-sdk/client-service-quotas'

export interface FakeEcsTask {
  taskArn: string
  family: string
  burstTaskId: string
  lastStatus: string
  stopCode?: string
  stoppedReason?: string
  containers?: { reason?: string; exitCode?: number }[]
}

export interface RunTaskEvent {
  sessionId: string
  taskId: string
  task: FakeEcsTask
}

export interface FakeAws {
  objects: Map<string, Buffer>
  calls: { service: string; name: string; input: Record<string, unknown> }[]
  ecsTasks: FakeEcsTask[]
  /** Called for every RunTask, after it returns. */
  onRunTask?: (ev: RunTaskEvent) => void | Promise<void>
  /** Make ListTasks/DescribeTasks fail with this error. */
  ecsListError?: Error
  /** Service Quotas values by quota code; a missing code is an error. */
  quotas: Record<string, number>
  put(key: string, body: Buffer | string): void
  text(key: string): string | undefined
  keys(prefix?: string): string[]
  callNames(service?: string): string[]
}

function notFound(key: string): Error {
  return Object.assign(new Error(`NoSuchKey: ${key}`), {
    name: 'NoSuchKey',
    $metadata: { httpStatusCode: 404 },
  })
}

function envValue(input: Record<string, unknown>, name: string): string {
  const overrides = input.overrides as
    | { containerOverrides?: { environment?: { name?: string; value?: string }[] }[] }
    | undefined
  for (const co of overrides?.containerOverrides ?? []) {
    for (const kv of co.environment ?? []) {
      if (kv.name === name) return kv.value ?? ''
    }
  }
  return ''
}

export function installFakeAws(): FakeAws {
  const fake: FakeAws = {
    objects: new Map(),
    calls: [],
    ecsTasks: [],
    quotas: { 'L-3032A538': 4000, 'L-36FBB829': 4000 },
    put(key, body) {
      this.objects.set(key, Buffer.from(body))
    },
    text(key) {
      return this.objects.get(key)?.toString('utf-8')
    },
    keys(prefix = '') {
      return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort()
    },
    callNames(service) {
      return this.calls.filter((c) => !service || c.service === service).map((c) => c.name)
    },
  }
  let taskDefRevision = 0
  const families = new Map<string, string>() // task definition ARN -> family

  vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name.replace(/Command$/, '')
    const input = cmd.input
    fake.calls.push({ service: 's3', name, input })
    switch (name) {
      case 'PutObject':
        fake.objects.set(input.Key as string, Buffer.from(input.Body as Buffer | string))
        return {}
      case 'GetObject': {
        const body = fake.objects.get(input.Key as string)
        if (!body) throw notFound(input.Key as string)
        return {
          Body: (async function* () {
            yield body
          })(),
        }
      }
      case 'DeleteObjects':
        for (const o of (input.Delete as { Objects: { Key: string }[] }).Objects) {
          fake.objects.delete(o.Key)
        }
        return {}
      case 'ListObjectsV2':
        return {
          Contents: fake.keys((input.Prefix as string) ?? '').map((Key) => ({ Key })),
        }
      default:
        throw new Error(`fake S3: unexpected ${name}`)
    }
  }) as never)

  vi.spyOn(ECSClient.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name.replace(/Command$/, '')
    const input = cmd.input
    fake.calls.push({ service: 'ecs', name, input })
    switch (name) {
      case 'RegisterTaskDefinition': {
        taskDefRevision++
        const arn = `arn:aws:ecs:us-east-1:123:task-definition/${input.family}:${taskDefRevision}`
        families.set(arn, input.family as string)
        return { taskDefinition: { taskDefinitionArn: arn } }
      }
      case 'DeregisterTaskDefinition':
        return {}
      case 'RunTask': {
        const taskId = envValue(input, 'BURST_TASK_ID')
        const sessionId = envValue(input, 'BURST_SESSION_ID')
        const task: FakeEcsTask = {
          taskArn: `arn:aws:ecs:us-east-1:123:task/burst-cluster/${sessionId}-${taskId}`,
          family: families.get(input.taskDefinition as string) ?? '',
          burstTaskId: taskId,
          lastStatus: 'PROVISIONING',
        }
        fake.ecsTasks.push(task)
        if (fake.onRunTask) {
          const hook = fake.onRunTask
          setImmediate(() => {
            void hook({ sessionId, taskId, task })
          })
        }
        return { tasks: [{ taskArn: task.taskArn }], failures: [] }
      }
      case 'ListTasks': {
        if (fake.ecsListError) throw fake.ecsListError
        const want = input.desiredStatus === 'STOPPED' ? 'STOPPED' : 'RUNNING'
        const arns = fake.ecsTasks
          .filter((t) => t.family === input.family)
          .filter((t) => (t.lastStatus === 'STOPPED' ? 'STOPPED' : 'RUNNING') === want)
          .map((t) => t.taskArn)
        return { taskArns: arns }
      }
      case 'DescribeTasks': {
        if (fake.ecsListError) throw fake.ecsListError
        const arns = input.tasks as string[]
        return {
          tasks: fake.ecsTasks
            .filter((t) => arns.includes(t.taskArn))
            .map((t) => ({
              taskArn: t.taskArn,
              lastStatus: t.lastStatus,
              stopCode: t.stopCode,
              stoppedReason: t.stoppedReason,
              containers: t.containers,
              overrides: {
                containerOverrides: [
                  { name: 'worker', environment: [{ name: 'BURST_TASK_ID', value: t.burstTaskId }] },
                ],
              },
            })),
          failures: [],
        }
      }
      default:
        throw new Error(`fake ECS: unexpected ${name}`)
    }
  }) as never)

  vi.spyOn(ServiceQuotasClient.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name.replace(/Command$/, '')
    fake.calls.push({ service: 'servicequotas', name, input: cmd.input })
    if (name !== 'GetServiceQuota') throw new Error(`fake Service Quotas: unexpected ${name}`)
    const value = fake.quotas[cmd.input.QuotaCode as string]
    if (value === undefined) {
      throw Object.assign(new Error('not authorized to perform servicequotas:GetServiceQuota'), {
        name: 'AccessDeniedException',
      })
    }
    return { Quota: { Value: value } }
  }) as never)

  vi.spyOn(EC2Client.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name.replace(/Command$/, '')
    fake.calls.push({ service: 'ec2', name, input: cmd.input })
    switch (name) {
      case 'DescribeVpcs':
        return { Vpcs: [{ VpcId: 'vpc-1' }] }
      case 'DescribeSubnets':
        return { Subnets: [{ SubnetId: 'subnet-1' }] }
      case 'DescribeSecurityGroups':
        return { SecurityGroups: [{ GroupId: 'sg-1' }] }
      default:
        throw new Error(`fake EC2: unexpected ${name}`)
    }
  }) as never)

  return fake
}
