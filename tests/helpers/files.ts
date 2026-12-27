import { expect } from 'vitest';
import { type Api, type Client, until, yamlWf } from './api.ts';

/** Write a file with a workflow step, as a customer does. A colleague approves the workflow, because it changes something. */
export async function writeFileStep(api: Api, tenant: string, path: string, content: string): Promise<void> {
  const step = { id: 'w', type: 'capability', uses: 'file-write@^1', with: { path, content }, idempotencyKey: 'k' };
  const author: Client = await api.key(['admin'], tenant);
  const made = await author.post('/v1/workflows', { manifest: yamlWf('write-flow', [step]) });
  expect(made.status, made.text).toBe(202);
  const approver = await api.key(['approver'], tenant);
  const approved = await approver.post(`/v1/changes/${made.body.change.id}/approve`, {});
  expect(approved.status, approved.text).toBe(200);
  const run = await author.post('/v1/workflows/write-flow/run', {});
  expect(run.status, run.text).toBeLessThan(300);
  await until(() => api.app.state.runs.getRun(run.body.run.id)?.status === 'succeeded');
}
