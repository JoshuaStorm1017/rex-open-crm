import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { isRecord } from './is-record';
import type { LlmProvider } from './llm/llm-provider';
import { startGateway, type RunningGateway } from './server';
import { createMockTwentyCrmClient } from './twenty/mock-twenty-crm-client';
import type { TwentyCrmClient } from './twenty/twenty-crm-client';

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    await close?.();
  }
});

describe('build_record_brief', () => {
  it('returns deal health, snapshot, and timeline highlights for the open opportunity', async () => {
    const client = createMockTwentyCrmClient();
    const deal = await client.createOpportunity({
      workspaceId: 'ws_demo',
      name: 'Acme renewal',
      stage: 'MEETING',
      amount: 75_000,
    });
    await client.createNote({
      workspaceId: 'ws_demo',
      title: 'Discovery',
      body: 'Aligned on scope',
      targetObject: 'opportunity',
      targetId: deal.id,
    });
    const gateway = await openGateway(client);
    const planned = await postJson(gateway, '/v1/ai/plan', {
      workspaceId: 'ws_demo',
      tools: [{ name: 'build_record_brief', args: { recordRef: 'open' } }],
      context: { objectName: 'opportunity', recordId: deal.id },
    });

    expect(planned.response.status).toBe(200);
    expect(planned.payload).toMatchObject({
      ok: true,
      answer: {
        summary: expect.stringContaining('Brief on'),
        brief: {
          headline: expect.stringContaining('Acme renewal'),
          health: {
            score: expect.any(Number),
            label: expect.stringMatching(/^(Hot|Warm|Cold)$/),
            reasons: expect.arrayContaining([expect.stringMatching(/Stage/)]),
          },
          snapshot: expect.arrayContaining([
            expect.stringContaining('Acme renewal'),
            'Stage: MEETING',
          ]),
          highlights: expect.arrayContaining(['Note — Discovery']),
          nextActions: expect.any(Array),
        },
      },
    });
    const before = client.created.length;
    expect(before).toBeGreaterThanOrEqual(2);
    expect(client.created).toHaveLength(before);
  });
});

describe('create_task', () => {
  it('writes a linked task from tools and undo removes it', async () => {
    const client = createMockTwentyCrmClient();
    const person = await client.createPerson({
      workspaceId: 'ws_demo',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
    const gateway = await openGateway(client);
    const planned = await postJson(gateway, '/v1/ai/plan', {
      workspaceId: 'ws_demo',
      tools: [
        {
          name: 'create_task',
          args: {
            title: 'Send proposal',
            body: 'Draft pricing',
            dueAt: '2026-12-01',
            targetObject: 'person',
            targetId: person.id,
          },
        },
      ],
    });

    expect(planned.payload).toMatchObject({
      ok: true,
      proposal: {
        tools: [
          expect.objectContaining({
            name: 'create_task',
            args: expect.objectContaining({ title: 'Send proposal' }),
          }),
        ],
      },
    });

    const acted = await postJson(gateway, '/v1/ai/act', {
      workspaceId: 'ws_demo',
      confirmed: true,
      proposalId: proposalId(planned.payload),
    });
    const task = client.created.find((record) => record.objectName === 'task');
    const target = client.created.find(
      (record) => record.objectName === 'taskTarget',
    );
    const undoId = undoIdFrom(acted.payload);

    expect(acted.response.status).toBe(200);
    expect(task?.properties.title).toBe('Send proposal');
    expect(target?.properties.taskId).toBe(task?.id);

    const undone = await postJson(gateway, '/v1/ai/undo', {
      workspaceId: 'ws_demo',
      confirmed: true,
      undoId,
    });

    expect(undone.response.status).toBe(200);
    expect(
      client.created.some(
        (record) => record.objectName === 'task' && record.id === task?.id,
      ),
    ).toBe(false);
    expect(
      client.created.some((record) => record.objectName === 'taskTarget'),
    ).toBe(false);
  });

  it('maps an open-record task intent through the mock planner', async () => {
    const client = createMockTwentyCrmClient();
    const deal = await client.createOpportunity({
      workspaceId: 'ws_demo',
      name: 'Pilot',
      stage: 'NEW',
    });
    const gateway = await openGateway(client);
    const planned = await postJson(gateway, '/v1/ai/plan', {
      workspaceId: 'ws_demo',
      intent: 'add a task: Follow up due 2026-06-15 on this deal',
      context: { objectName: 'opportunity', recordId: deal.id },
    });

    expect(planned.payload).toMatchObject({
      ok: true,
      proposal: {
        tools: [
          {
            name: 'create_task',
            args: {
              title: 'Follow up',
              dueAt: '2026-06-15',
              targetObject: 'opportunity',
              targetId: deal.id,
            },
          },
        ],
      },
    });
  });
});

describe('task undo etag', () => {
  it('refuses a changed task and keeps the undo for a later retry', async () => {
    const client = createMockTwentyCrmClient();
    const company = await client.createCompany({
      workspaceId: 'ws_demo',
      name: 'Acme',
    });
    const gateway = await openGateway(client);
    const planned = await postJson(gateway, '/v1/ai/plan', {
      workspaceId: 'ws_demo',
      tools: [
        {
          name: 'create_task',
          args: {
            title: 'Book kickoff',
            targetObject: 'company',
            targetId: company.id,
          },
        },
      ],
    });
    const acted = await postJson(gateway, '/v1/ai/act', {
      workspaceId: 'ws_demo',
      confirmed: true,
      proposalId: proposalId(planned.payload),
    });
    const task = client.created.find((record) => record.objectName === 'task');
    const undoId = undoIdFrom(acted.payload);

    if (!task) {
      throw new Error('Expected a task.');
    }

    task.etag = 'v9';
    task.properties.title = 'Rescheduled';
    const blocked = await postJson(gateway, '/v1/ai/undo', {
      workspaceId: 'ws_demo',
      confirmed: true,
      undoId,
    });

    expect(blocked.response.status).toBe(412);
    expect(blocked.payload).toMatchObject({
      refused: true,
      reason: 'precondition_failed',
    });

    task.etag = 'v1';
    const retried = await postJson(gateway, '/v1/ai/undo', {
      workspaceId: 'ws_demo',
      confirmed: true,
      undoId,
    });

    expect(retried.response.status).toBe(200);
    expect(client.created.some((record) => record.id === task.id)).toBe(false);
  });
});

async function openGateway(
  client: TwentyCrmClient,
  llm?: LlmProvider,
): Promise<RunningGateway> {
  const gateway = await startGateway({
    port: 0,
    statePath: path.join(mkdtempSync(path.join(tmpdir(), 'rex-ai-round11-')), 'state.sqlite'),
    client,
    ...(llm ? { llm } : {}),
  });
  closers.push(() => gateway.close());

  return gateway;
}

async function postJson(
  gateway: RunningGateway,
  pathName: string,
  body: unknown,
): Promise<{ response: Response; payload: unknown }> {
  const response = await fetch(`${gateway.url}${pathName}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-rex-member': 'ada@analytical.example',
    },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json();

  return { response, payload };
}

function proposalId(payload: unknown): string {
  if (
    isRecord(payload) &&
    isRecord(payload.proposal) &&
    typeof payload.proposal.id === 'string'
  ) {
    return payload.proposal.id;
  }

  throw new Error('Missing proposal id');
}

function undoIdFrom(payload: unknown): string {
  if (
    isRecord(payload) &&
    isRecord(payload.undo) &&
    typeof payload.undo.id === 'string'
  ) {
    return payload.undo.id;
  }

  throw new Error('Missing undo id');
}