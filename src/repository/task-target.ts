import { z } from 'zod';
import { normalizePath, type Repository, type SourceLines } from './repository.ts';
import { savedSourceRangeSchema, sourceRangeSchema } from './repository-tools.ts';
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

export async function groundTaskTarget(repository: Repository, proposal: {
  targetId?: string; target?: SourceTargetProposal; source?: z.infer<typeof sourceRangeSchema>;
}): Promise<TaskTarget> {
  const index = await repository.index;
  const id = proposal.targetId;
  const reference = proposal.target?.source ?? proposal.source;
  if (proposal.target || (id && index.files.has(id)) || (!id && reference)) {
    const kind = proposal.target?.kind ?? (id ? 'file' : 'source');
    const path = normalizePath(reference?.path ?? id!);
    const startLine = reference?.startLine ?? 1;
    const endLine = reference?.endLine ?? startLine;
    const source = await currentLocation(repository, { path, startLine, endLine });
    const targetId = sourceTargetId(kind, source);
    if (id && id !== targetId && (kind !== 'file' || id !== path)) throw new Error('The supplied target ID does not match its path or range.');
    return { kind, id: targetId, source };
  }
  if (!id) throw new Error('Supply an indexed target ID or a source location.');
  const indexed = await indexedTarget(repository, id);
  const startLine = indexed.entity.startLine ?? 1;
  const source = await currentLocation(repository, reference ?? { path: indexed.entity.filePath,
    startLine, endLine: indexed.entity.endLine ?? startLine });
  if (!matchesIndexedSource(indexed, source)) throw new Error('The indexed target does not match the current source location.');
  return { kind: indexed.kind, id, source };
}

async function currentLocation(repository: Repository, range: z.infer<typeof sourceRangeSchema>) {
  const path = normalizePath(range.path);
  const { sha256, totalLines } = await repository.readLines(path, 1, 1);
  if (range.endLine > totalLines) throw new Error('The target extends beyond the end of the source file.');
  return { ...range, path, sha256 };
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
