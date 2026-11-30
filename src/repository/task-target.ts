import { z } from 'zod';
import type { SubmissionRead } from '../runtime/agent-runtime.ts';
import { normalizePath, type Repository, type SourceLines } from './repository.ts';
import { savedSourceRangeSchema, sourceRangeSchema, verifyReadRange } from './repository-tools.ts';
import { stableId } from './source-symbols.ts';

export const nonempty = z.string().trim().min(1);
export const auditGoalSchema = z.object({ id: nonempty, title: nonempty, description: nonempty });
export const proposedGoalSchema = auditGoalSchema.partial({ id: true });

const sourceKinds = ['file', 'source'] as const;
export const sourceTargetProposalSchema = z.object({ kind: z.enum(sourceKinds), source: sourceRangeSchema });
export const taskTargetSchema = z.object({
  kind: z.enum(['entry', 'symbol', ...sourceKinds]), id: nonempty, source: savedSourceRangeSchema,
});
export type TaskTarget = z.infer<typeof taskTargetSchema>;
type SourceTargetProposal = z.infer<typeof sourceTargetProposalSchema>;

function sourceTargetId(kind: 'file' | 'source', source: Pick<SourceLines, 'path' | 'startLine' | 'endLine'>) {
  return stableId(kind, kind === 'file' ? [source.path] : [source.path, source.startLine, source.endLine]);
}

async function indexedTarget(repository: Repository, id: string) {
  const index = await repository.index;
  const entry = index.entries.get(id);
  const symbol = index.symbols.get(id);
  const entity = entry ?? symbol;
  if (!entity) throw new Error('Unknown repository entry or symbol ID: ' + id);
  return { index, entry, entity, kind: entry ? 'entry' as const : 'symbol' as const };
}

function matchesIndexedSource({ index, entry, entity }: Awaited<ReturnType<typeof indexedTarget>>, source: SourceLines) {
  const associatedFile = entity.filePath === source.path || (entry?.startLine === undefined && entry?.sourcePath === source.path);
  const coversDeclaration = entity.startLine === undefined || (source.startLine <= entity.startLine && entity.startLine <= source.endLine);
  return associatedFile && coversDeclaration && index.files.get(source.path)?.contentHash === source.sha256;
}

export class TargetReadRequired extends Error {
  readonly read: SubmissionRead;

  constructor(id: string, read: SubmissionRead) {
    super(`Indexed target ${id} needs its declaration or associated file read in this planning session.`);
    this.read = read;
  }
}

export async function groundTaskTarget(repository: Repository, observed: SourceLines[], proposal: {
  targetId?: string; target?: SourceTargetProposal; source?: z.infer<typeof sourceRangeSchema>;
}): Promise<TaskTarget> {
  const reference = proposal.target?.source ?? proposal.source;
  if (!reference) {
    const id = proposal.targetId;
    if (!id) throw new Error('Supply an existing entry or symbol ID or a file/source target.');
    const indexed = await indexedTarget(repository, id);
    const read = observed.findLast((range) => matchesIndexedSource(indexed, range));
    if (read && await repository.isCurrent(read)) return { kind: indexed.kind, id, source: read };
    const line = indexed.entity.startLine ?? 1;
    throw new TargetReadRequired(id, indexed.kind === 'symbol'
      ? { name: 'get_symbol_code', args: { symbolId: id } }
      : { name: 'read_lines', args: { path: indexed.entity.filePath, startLine: line, endLine: line } });
  }
  const source = await verifyReadRange(repository, observed, { ...reference, path: normalizePath(reference.path) });
  if (!source) throw new Error('The proposed target source was not fully read or has changed.');
  if (proposal.target) {
    const kind = proposal.target.kind;
    const id = sourceTargetId(kind, source);
    if (proposal.targetId && id !== proposal.targetId) throw new Error('The supplied target ID does not match its source.');
    return { kind, id, source };
  }
  if (!proposal.targetId) throw new Error('Supply an existing entry or symbol ID or a file/source target.');
  const indexed = await indexedTarget(repository, proposal.targetId);
  if (!matchesIndexedSource(indexed, source)) {
    throw new Error('The current evidence must cover the indexed target declaration or its associated file.');
  }
  return { kind: indexed.kind, id: proposal.targetId, source };
}

export async function verifyTaskTarget(repository: Repository, id: string, target: TaskTarget) {
  if (id !== target.id || normalizePath(target.source.path) !== target.source.path) {
    throw new Error('The target ID or repository-relative path does not match the source target.');
  }
  if (!await repository.isCurrent(target.source)) throw new Error('The task target source changed or is unavailable. Refresh its source evidence.');
  if (target.kind === 'file' || target.kind === 'source') {
    if (target.id !== sourceTargetId(target.kind, target.source)) throw new Error('The task target ID does not match its source.');
  } else {
    const indexed = await indexedTarget(repository, target.id);
    if (target.kind !== indexed.kind || !matchesIndexedSource(indexed, target.source)) {
      throw new Error('The indexed task target kind or declaration does not match its source.');
    }
  }
}
