import type {
  CreatedRecord,
  TwentyCrmClient,
  TwentyObjectName,
} from '../twenty/twenty-crm-client';
import type { PlanAnswerRecord, PlanBrief, PlanBriefHealth } from './types';

export type BuildRecordBriefInput = {
  objectName: TwentyObjectName;
  recordId: string;
  label: string;
};

const STAGE_BASE: Record<string, number> = {
  NEW: 42,
  SCREENING: 52,
  MEETING: 62,
  PROPOSAL: 78,
  CUSTOMER: 92,
};

export async function buildRecordBrief(
  client: TwentyCrmClient,
  workspaceId: string,
  input: BuildRecordBriefInput,
): Promise<{ brief: PlanBrief; records: PlanAnswerRecord[] }> {
  const record = await client.getRecord({
    workspaceId,
    objectName: input.objectName,
    id: input.recordId,
  });

  const [notes, tasks, activities] = await Promise.all([
    client.searchNotes({
      workspaceId,
      query: 'record',
      limit: 8,
      recordId: input.recordId,
    }),
    client.searchTasks({
      workspaceId,
      query: 'record',
      limit: 8,
      recordId: input.recordId,
    }),
    client.searchActivities({
      workspaceId,
      query: 'record',
      limit: 8,
      recordId: input.recordId,
    }),
  ]);

  const snapshot = snapshotLines(record);
  const highlights = timelineHighlights(notes, tasks, activities);
  const health =
    input.objectName === 'opportunity'
      ? scoreOpportunity(record, tasks, notes, activities)
      : undefined;
  const nextActions = suggestNext(input.objectName, record, notes, tasks);

  return {
    brief: {
      headline: `Brief on ${record.label}`,
      ...(health ? { health } : {}),
      snapshot,
      highlights,
      nextActions,
    },
    records: [...notes, ...tasks, ...activities].map(toAnswerRecord),
  };
}

function snapshotLines(record: CreatedRecord): string[] {
  if (record.objectName === 'opportunity') {
    const lines: string[] = [`Deal: ${record.label}`];
    const stage = record.properties.stage;

    if (typeof stage === 'string') {
      lines.push(`Stage: ${stage}`);
    }

    const amount = record.properties.amount;

    if (typeof amount === 'number') {
      lines.push(`Amount: ${amount.toLocaleString('en-US')}`);
    }

    const closeDate = record.properties.closeDate;

    if (typeof closeDate === 'string') {
      lines.push(`Close: ${closeDate}`);
    }

    return lines;
  }

  if (record.objectName === 'person') {
    const lines: string[] = [`Person: ${record.label}`];
    const email = record.properties.email;
    const jobTitle = record.properties.jobTitle;

    if (typeof email === 'string') {
      lines.push(`Email: ${email}`);
    }

    if (typeof jobTitle === 'string') {
      lines.push(`Title: ${jobTitle}`);
    }

    return lines;
  }

  const lines: string[] = [`Company: ${record.label}`];
  const domain = record.properties.domain ?? record.properties.website;
  const city = record.properties.city;

  if (typeof domain === 'string') {
    lines.push(`Domain: ${domain}`);
  }

  if (typeof city === 'string') {
    lines.push(`City: ${city}`);
  }

  return lines;
}

function timelineHighlights(
  notes: CreatedRecord[],
  tasks: CreatedRecord[],
  activities: CreatedRecord[],
): string[] {
  const highlights: string[] = [];

  for (const note of notes.slice(0, 4)) {
    highlights.push(`Note — ${note.label}`);
  }

  for (const task of tasks.slice(0, 4)) {
    highlights.push(`Task — ${task.label}`);
  }

  for (const activity of activities.slice(0, 4)) {
    highlights.push(`Activity — ${activity.label}`);
  }

  return highlights;
}

function scoreOpportunity(
  record: CreatedRecord,
  tasks: CreatedRecord[],
  notes: CreatedRecord[],
  activities: CreatedRecord[],
): PlanBriefHealth {
  const stage =
    typeof record.properties.stage === 'string'
      ? record.properties.stage
      : 'NEW';
  let score = STAGE_BASE[stage] ?? 40;
  const reasons: string[] = [`Stage is ${stage}.`];

  const openTasks = tasks.filter(
    (task) => !String(task.properties.title ?? task.label).match(/\bdone\b/i),
  );

  if (openTasks.length === 0) {
    score -= 12;
    reasons.push('No open tasks on this deal.');
  } else if (openTasks.length > 3) {
    score -= 6;
    reasons.push(`${openTasks.length} tasks still open.`);
  } else {
    score += 4;
    reasons.push(`${openTasks.length} follow-up task(s) in flight.`);
  }

  if (notes.length === 0 && activities.length === 0) {
    score -= 10;
    reasons.push('No recent notes or activities.');
  } else {
    score += Math.min(8, notes.length + activities.length);
    reasons.push('Timeline has recent signal.');
  }

  const amount = record.properties.amount;

  if (typeof amount === 'number' && amount >= 50_000) {
    score += 5;
    reasons.push('High-value deal.');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  const label = score >= 80 ? 'Hot' : score >= 50 ? 'Warm' : 'Cold';

  return { score, label, reasons };
}

function suggestNext(
  objectName: TwentyObjectName,
  record: CreatedRecord,
  notes: CreatedRecord[],
  tasks: CreatedRecord[],
): string[] {
  const actions: string[] = [];

  if (tasks.length === 0) {
    actions.push('Add a follow-up task for the next step.');
  }

  if (notes.length === 0) {
    actions.push('Log a note after the last touchpoint.');
  }

  if (objectName === 'opportunity') {
    const stage =
      typeof record.properties.stage === 'string'
        ? record.properties.stage
        : 'NEW';

    if (stage === 'NEW' || stage === 'SCREENING') {
      actions.push('Book a discovery meeting and move stage to Meeting.');
    }

    if (stage === 'MEETING') {
      actions.push('Send a proposal and advance stage to Proposal.');
    }
  }

  if (actions.length === 0) {
    actions.push('Review open tasks and update the deal stage if it moved.');
  }

  return actions.slice(0, 4);
}

function toAnswerRecord(record: CreatedRecord): PlanAnswerRecord {
  return {
    id: record.id,
    objectName: record.objectName,
    label: record.label,
    ...(record.properties.body
      ? { detail: String(record.properties.body).slice(0, 120) }
      : {}),
  };
}