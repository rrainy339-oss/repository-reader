import type { Api, Model, Models } from '@earendil-works/pi-ai';
import type { z } from 'zod';
import { repositoryRecordId, type RepositoryMap } from '../repository/map.ts';
import type { Repository, SourceLines } from '../repository/repository.ts';
import { stableId } from '../repository/source-symbols.ts';
import { RunStopped, type RunBudget } from '../runtime/budget.ts';
import { detectTask } from './detection.ts';
import { mergeDiscoverySources, taskProposalKey, type discoverStateSchema, type discoverTasks } from './discover.ts';
import { validateCandidate, type ValidationRequest, type validationContextSchema } from './validator.ts';

type State = z.output<typeof discoverStateSchema>;
type Feedback = State['feedback'][number] & {
  status: 'pending' | 'processed' | 'resolved' | 'unresolved' | 'not_applicable';
  candidateId?: string;
  resolutionReason?: string;
  resolutionEvidence?: SourceLines[];
  workIds?: string[];
  blocking?: boolean;
  retry?: boolean;
  history?: { status: Feedback['status']; reason?: string; remainingQuestions?: string[]; workIds?: string[]; evidence?: SourceLines[] }[];
};
type Action = Awaited<ReturnType<typeof discoverTasks>>['actions'][number];
type Detection = Awaited<ReturnType<typeof detectTask>>;
type Validation = Awaited<ReturnType<typeof validateCandidate>>;
type Supplements = NonNullable<ValidationRequest['supplements']>;
type Attempt = { detection: Detection; validations: (Validation & { candidateId: string })[]; supplementInputs?: Record<string, string>;
  candidateLinkIssues?: { candidateIndex: number; priorCandidateId: string; reason: string }[] };
type Candidate = {
  id: string;
  attempt: Attempt;
  index: number;
  versions: { attempt: number; candidateIndex: number }[];
  supplementReview?: { attempt: Attempt; answers: Supplements };
  status: 'pending' | Validation['verdict'] | 'blocked' | 'stale';
  validation?: Validation;
  reason?: string;
};
type AuditTask = {
  id: string;
  action: Extract<Action, { kind: 'create_task' }>;
  status: State['tasks'][number]['status'];
  followUp: string[];
  attempts: Attempt[];
  candidates: Candidate[];
  reason?: string;
};
type BatchSelector = { taskIds?: string[]; targetId?: string; module?: string; goalId?: string;
  priority?: NonNullable<AuditTask['action']['priority']>; limit?: number; reinvestigate?: boolean };

const pendingCandidates = (task: AuditTask) => task.candidates.filter(({ status }) => status === 'pending');
const priorityOrder = { high: 0, normal: 1, low: 2 };
const candidateDraft = (item: Pick<Candidate, 'attempt' | 'index'>) => item.attempt.detection.candidates[item.index - 1];
const evidenceFor = (evidence: Detection['evidence'], ids: string[]) =>
  evidence.filter(({ id }) => ids.includes(id)).map(({ source, observation }) => ({ source, observation }));

function candidateKey(item: Pick<Candidate, 'attempt' | 'index'>) {
  const { claim, rule, evidenceIds, counterevidenceIds, openQuestions } = candidateDraft(item);
  const evidence = item.attempt.detection.evidence;
  const references = (ids: string[]) => evidenceFor(evidence, ids).map((entry) => JSON.stringify(entry)).sort();
  return JSON.stringify([claim, rule, references(evidenceIds), references(counterevidenceIds), openQuestions]);
}

function supplementKey(result: Detection['supplementResults'][number]) {
  return JSON.stringify([result.status, result.conclusion, result.uncertainties,
    result.evidence.map(({ source, observation }) => JSON.stringify({ source, observation })).sort()]);
}

export function createAuditScheduler({
  repository, models, model, budget, context, goals, getMap, startChild, stopReason, recordFailure,
}: {
  repository: Repository; models: Models; model: Model<Api>; budget: RunBudget;
  context: z.output<typeof validationContextSchema>; goals: State['goals'];
  getMap: () => RepositoryMap | undefined; startChild: () => void; stopReason: () => string | undefined;
  recordFailure: (tool: string, input: object, error: unknown) => string;
}) {
  const tasks = new Map<string, AuditTask>();
  const feedback = new Map<string, Feedback>();
  const targets = () => new Map([...tasks.values()].flatMap(({ action }) =>
    action.target ? [[action.targetId, action.target] as const] : []));
  const interrupted = (error: unknown, signal?: AbortSignal) => budget.signal.aborted || signal?.aborted
    || (error instanceof RunStopped && error.reason === budget.exhausted?.reason);
  const strategySignals = () => [...feedback.values()].filter(({ kind, status }) => kind !== 'verification_gap' && status === 'pending');
  const evidenceRequests = (task: AuditTask) => [...feedback.values()].filter(({ kind, taskId, status }) =>
    kind === 'verification_gap' && taskId === task.id && status === 'pending');
  const hasWork = (task: AuditTask) => task.status === 'pending' || pendingCandidates(task).length > 0 || evidenceRequests(task).length > 0;

  function recordFeedback(item: Feedback, status: Feedback['status'], reason?: string, evidence?: SourceLines[]) {
    if (item.status !== 'pending' && (item.status !== status || reason !== (item.resolutionReason ?? item.reasonUnresolved)
      || JSON.stringify(evidence) !== JSON.stringify(item.resolutionEvidence))) {
      (item.history ??= []).push({ status: item.status, reason: item.resolutionReason ?? item.reasonUnresolved,
        remainingQuestions: item.remainingQuestions, workIds: item.workIds, evidence: item.resolutionEvidence });
    }
    item.status = status;
    item.reasonUnresolved = status === 'unresolved' ? reason : undefined;
    item.resolutionReason = status === 'resolved' || status === 'processed' || status === 'not_applicable' ? reason : undefined;
    item.resolutionEvidence = evidence;
  }

  function applyTask(action: Exclude<Action, { kind: 'request_repository_read' }>) {
    if (action.kind === 'create_task') {
      const key = taskProposalKey(action);
      const existing = [...tasks.values()].find((task) => taskProposalKey(task.action) === key);
      if (existing) {
        mergeTaskReferences(existing, action);
        return existing.id;
      }
      const id = 'task-' + (tasks.size + 1);
      tasks.set(id, { id, action, status: 'pending', followUp: [], attempts: [], candidates: [] });
      return id;
    }
    const task = tasks.get(action.taskId)!;
    mergeTaskReferences(task, action);
    if (!task.followUp.includes(action.note)) task.followUp.push(action.note);
    task.status = 'pending';
    task.reason = undefined;
    return task.id;
  }

  function mergeTaskReferences(task: AuditTask, action: Action) {
    task.action.discoverySources = mergeDiscoverySources(task.action.discoverySources, action.discoverySources);
    task.action.relatedRecordIds = [...new Set([...task.action.relatedRecordIds, ...action.relatedRecordIds])];
    task.action.startingPoints = [...new Map([...task.action.startingPoints, ...action.startingPoints]
      .map((source) => [JSON.stringify(source), source])).values()];
  }

  function routeLeads(task: AuditTask, leads: Detection['leads'], candidateId?: string) {
    for (const lead of leads) {
      const kind = lead.kind ?? 'discovery_lead';
      const id = stableId('feedback', [kind, task.id, candidateId, lead.question]);
      const previous = feedback.get(id);
      if (previous) {
        const known = new Set(previous.evidence?.map((source) => JSON.stringify(source)));
        const addedEvidence = lead.evidence.filter((source) => !known.has(JSON.stringify(source)));
        const blocking = kind === 'repository_context' ? lead.blocking : undefined;
        if (!addedEvidence.length && previous.reason === lead.reason && previous.blocking === blocking) continue;
        previous.evidence = [...previous.evidence ?? [], ...addedEvidence];
        previous.reason = lead.reason;
        previous.blocking = blocking;
        recordFeedback(previous, 'pending');
        continue;
      }
      feedback.set(id, { id, kind, status: 'pending', taskId: task.id, question: lead.question,
        reason: lead.reason, note: lead.question, evidence: lead.evidence, recordIds: [task.action.targetId],
        ...(kind === 'repository_context' ? { candidateId, blocking: lead.blocking } : {}) });
    }
  }

  function queueEvidenceRequest(task: AuditTask, candidate: Candidate, question: string, evidence: SourceLines[], retry = false) {
    const id = stableId('verification', [candidate.id, question]);
    const item = feedback.get(id);
    if (item) {
      recordFeedback(item, 'pending');
      item.evidence = evidence;
      if (retry) item.retry = true;
    } else {
      feedback.set(id, { id, kind: 'verification_gap', taskId: task.id, candidateId: candidate.id,
        note: question, evidence, status: 'pending', recordIds: [task.action.targetId] });
    }
  }

  function applyRepositoryAnswer(item: Feedback) {
    const task = item.taskId && tasks.get(item.taskId);
    if (!task || !item.resolutionEvidence?.length || !['resolved', 'unresolved'].includes(item.status) || item.blocking === false) return;
    const candidate = task.candidates.find(({ id }) => id === item.candidateId);
    if (candidate) {
      if (['needs_evidence', 'blocked', 'stale'].includes(candidate.status)) {
        queueEvidenceRequest(task, candidate, item.question ?? item.note, item.resolutionEvidence, true);
      }
    } else {
      task.status = 'pending';
      task.reason = undefined;
    }
  }

  function registerCandidates(task: AuditTask, attempt: Attempt) {
    const drafts = attempt.detection.candidates;
    for (const [offset, draft] of drafts.entries()) {
      const index = offset + 1;
      const version = { attempt: task.attempts.length, candidateIndex: index };
      const prior = draft.priorCandidateId && task.candidates.find(({ id }) => id === draft.priorCandidateId);
      const conflict = draft.priorCandidateId && drafts.filter((candidate) => candidate.priorCandidateId === draft.priorCandidateId).length > 1;
      const revision = prior && !conflict ? prior : undefined;
      if (draft.priorCandidateId && !revision) {
        (attempt.candidateLinkIssues ??= []).push({ candidateIndex: index, priorCandidateId: draft.priorCandidateId,
          reason: conflict ? 'More than one candidate revises this ID.' : 'The prior candidate ID is unknown to this task.' });
      }
      const key = candidateKey({ attempt, index });
      const existing = revision ?? task.candidates.find((item) => candidateKey(item) === key);
      if (existing) {
        if (existing.status === 'stale' || existing.status === 'blocked' || candidateKey(existing) !== key) {
          existing.versions.push(version);
          Object.assign(existing, { attempt, index, status: 'pending', validation: undefined, reason: undefined });
        }
        continue;
      }
      task.candidates.push({ id: task.id + '-candidate-' + (task.candidates.length + 1), attempt, index,
        versions: [version], status: 'pending' });
    }
  }

  function registerSupplements(task: AuditTask, attempt: Attempt, requests: Feedback[]) {
    const results = new Map(attempt.detection.supplementResults.map((result) => [result.requestId, result]));
    for (const item of task.candidates) {
      const answers: Supplements = [];
      for (const request of requests.filter(({ candidateId }) => candidateId === item.id)) {
        const result = results.get(request.id);
        const repeated = !request.retry && result && task.attempts.slice(0, -1).some(({ detection, supplementInputs }) =>
          supplementInputs?.[request.id] === attempt.supplementInputs?.[request.id] && detection.supplementResults.some((previous) => previous.requestId === request.id && supplementKey(previous) === supplementKey(result)));
        request.retry = undefined;
        if (result && result.status !== 'unresolved' && result.evidence.length && (!repeated || item.attempt === attempt)) {
          recordFeedback(request, 'processed');
          answers.push({ requestId: request.id, question: request.note, conclusion: result.conclusion,
            evidence: result.evidence, uncertainties: result.uncertainties });
        } else {
          recordFeedback(request, 'unresolved', repeated ? 'This request already received the same answer and evidence.'
            : result?.conclusion ?? 'The investigation returned no grounded answer.');
        }
      }
      if (!answers.length) continue;
      item.supplementReview = { attempt, answers };
      item.status = 'pending';
      item.validation = undefined;
      item.reason = undefined;
    }
  }

  async function investigate(task: AuditTask, signal?: AbortSignal) {
    const previousStatus = task.status;
    const requests = task.status === 'pending' ? [] : evidenceRequests(task);
    const previous = task.attempts.at(-1)?.detection;
    const related = task.candidates.filter(({ id }) => requests.some(({ candidateId }) => candidateId === id));
    const repositoryContext = [...feedback.values()].flatMap((item) =>
      item.kind === 'repository_context' && item.taskId === task.id && item.resolutionEvidence?.length
        ? [{ requestId: item.id, question: item.question ?? item.note, answer: (item.resolutionReason ?? item.reasonUnresolved)!,
          status: item.status === 'resolved' ? 'answered' as const : 'partial' as const,
          candidateId: item.candidateId, evidence: item.resolutionEvidence }] : []);
    task.status = 'in_progress';
    try {
      startChild();
      const detection = await detectTask({ root: repository.root, repository, map: getMap(), task: { ...task.action,
        taskId: task.id, goal: goals.find(({ id }) => id === task.action.goalId), startingPoints: [
          ...task.action.startingPoints, ...repositoryContext.flatMap(({ evidence }) => evidence), ...requests.flatMap(({ evidence }) => evidence ?? []),
        ] }, context: { businessRules: context.rules.map(({ rule }) => rule), followUp: task.followUp, repositoryContext,
        previousInvestigation: previous && { summary: previous.assessment.summary, evidence: previous.evidence,
          requests: related.map((item) => {
            const { claim, rule } = candidateDraft(item);
            return { candidateId: item.id, claim, rule, evidenceRequests: requests.filter(({ candidateId }) => candidateId === item.id)
              .map((request) => ({ id: request.id, question: request.note, evidence: request.evidence,
                previous: task.attempts.flatMap(({ detection }) => detection.supplementResults
                  .filter(({ requestId }) => requestId === request.id).map(({ status, conclusion, uncertainties, evidence }) =>
                    ({ status, conclusion, uncertainties, evidence: evidence.map(({ source }) => source) }))) })) };
          }) },
      }, runBudget: budget, signal }, models, model);
      const supplementInputs = requests.length ? Object.fromEntries(requests.map(({ id, candidateId, evidence }) => {
        const candidate = related.find(({ id }) => id === candidateId)!;
        return [id, JSON.stringify([candidateKey(candidate), evidence?.map((source) => JSON.stringify(source)).sort()])];
      })) : undefined;
      const attempt: Attempt = { detection, validations: [], supplementInputs };
      task.attempts.push(attempt);
      registerCandidates(task, attempt);
      registerSupplements(task, attempt, requests);
      task.status = requests.length ? previousStatus : detection.assessment.status === 'blocked' ? 'blocked' : 'completed';
      task.reason = detection.assessment.status === 'blocked' ? detection.assessment.summary : undefined;
      routeLeads(task, detection.leads);
      return { taskId: task.id, status: task.status, assessment: detection.assessment.summary };
    } catch (error) {
      task.reason = recordFailure('run_detection', { taskId: task.id }, error);
      const paused = interrupted(error, signal);
      task.status = requests.length || paused ? previousStatus : 'blocked';
      if (!paused) for (const item of requests) recordFeedback(item, 'unresolved', task.reason);
      return { taskId: task.id, status: task.status, reason: task.reason };
    }
  }

  async function validate(task: AuditTask, item: Candidate, signal?: AbortSignal) {
    const review = item.supplementReview;
    try {
      startChild();
      const result = await validateCandidate({ root: repository.root, repository, map: getMap(), detection: item.attempt.detection,
        candidateIndex: item.index, context, supplements: review?.answers, runBudget: budget, signal }, models, model);
      (review?.attempt ?? item.attempt).validations.push({ ...result, candidateId: item.id });
      item.validation = result;
      item.status = result.verdict;
      item.reason = result.verdict === 'needs_evidence' ? result.summary : undefined;
      routeLeads(task, result.leads, item.id);
    } catch (error) {
      item.reason = recordFailure('run_validator', { taskId: task.id, candidateId: item.id, candidateIndex: item.index }, error);
      item.status = interrupted(error, signal) ? 'pending' : 'blocked';
    }
    if (review && item.status !== 'pending') {
      for (const { requestId, conclusion } of review.answers) {
        const answer = item.validation?.addressedRequests.find((answer) => answer.requestId === requestId);
        const sources = answer && item.validation?.evidence.filter(({ id }) => answer.evidenceIds.includes(id)).map(({ source }) => source);
        recordFeedback(feedback.get(requestId)!, answer ? 'resolved' : 'unresolved',
          answer ? conclusion : item.reason ?? 'The requested evidence is still insufficient.', sources);
      }
      item.supplementReview = undefined;
    }
    if (item.status === 'needs_evidence' && item.validation) {
      for (const note of item.validation.neededEvidence) {
        const evidence = item.validation.requestEvidence.filter(({ question }) => question === note).flatMap(({ evidence }) => evidence);
        queueEvidenceRequest(task, item, note, evidence);
      }
    }
    return { taskId: task.id, candidateId: item.id, status: item.status, summary: item.validation?.summary, reason: item.reason };
  }

  function select({ taskIds, targetId, module, goalId, priority, limit, reinvestigate }: BatchSelector) {
    const mapRecords = new Map(getMap()?.records.map((record) => [repositoryRecordId(record), record]));
    const requested = taskIds?.map((id) => {
      const task = tasks.get(id);
      if (!task) throw new Error('Unknown task ID: ' + id);
      return task;
    });
    return (requested ? [...new Set(requested)] : [...tasks.values()].sort((a, b) =>
      priorityOrder[a.action.priority ?? 'normal'] - priorityOrder[b.action.priority ?? 'normal']))
      .filter((task) => {
        const { action } = task;
        const target = mapRecords.get(action.targetId);
        return (reinvestigate || hasWork(task)) && (!targetId || action.targetId === targetId) && (!goalId || action.goalId === goalId)
          && (!priority || (action.priority ?? 'normal') === priority)
          && (!module || [action.targetId, action.target?.source.path, target?.subject,
            ...target?.evidence.map(({ path }) => path) ?? [], ...action.relatedRecordIds.map((id) => mapRecords.get(id)?.subject)]
            .some((value) => value?.toLowerCase().includes(module.toLowerCase())));
      }).slice(0, limit);
  }

  async function runBatch(selector: BatchSelector, signal?: AbortSignal) {
    const investigations: Awaited<ReturnType<typeof investigate>>[] = [];
    const validations: Awaited<ReturnType<typeof validate>>[] = [];
    const selected = select(selector);
    if (selector.reinvestigate) {
      for (const task of selected) {
        task.status = 'pending';
        task.reason = undefined;
        for (const request of feedback.values()) {
          if (request.kind !== 'verification_gap' || request.taskId !== task.id || request.status !== 'unresolved') continue;
          recordFeedback(request, 'pending');
          request.retry = true;
        }
      }
    }
    const existingSignals = new Set(strategySignals().map(({ id }) => id));
    const stopped = () => stopReason() ?? (signal?.aborted ? 'cancelled' : undefined);
    let boundary: 'batch_complete' | 'strategy_signal' = 'batch_complete';
    const queue = [...selected];
    for (let cursor = 0; cursor < queue.length && !stopped(); cursor++) {
      const task = queue[cursor];
      if (!hasWork(task)) continue;
      if (task.status === 'pending' || !pendingCandidates(task).length) investigations.push(await investigate(task, signal));
      for (const candidate of pendingCandidates(task)) {
        if (stopped()) break;
        validations.push(await validate(task, candidate, signal));
      }
      if (strategySignals().some(({ id }) => !existingSignals.has(id))) { boundary = 'strategy_signal'; break; }
      if (hasWork(task)) queue.push(task);
    }
    return { stop: stopped() ?? boundary, selected: selected.length, investigations: investigations.length,
      validations: validations.length, recentInvestigations: investigations.slice(-6), recentValidations: validations.slice(-6) };
  }

  async function checkFindings() {
    const current = new Map<string, Promise<boolean>>();
    function isCurrent(range: SourceLines) {
      const key = JSON.stringify(range);
      if (!current.has(key)) current.set(key, repository.isCurrent(range));
      return current.get(key)!;
    }
    for (const task of tasks.values()) {
      for (const item of task.candidates) {
        const validation = item.validation;
        if (!validation || (item.status !== 'supported' && item.status !== 'refuted')) continue;
        const draft = candidateDraft(item);
        const target = item.attempt.detection.target;
        const used = [...validation.decisionEvidenceIds, ...validation.ruleEvidenceIds,
          ...validation.addressedRequests.flatMap(({ evidenceIds }) => evidenceIds)];
        const ranges = [...evidenceFor(item.attempt.detection.evidence, [...draft.evidenceIds, ...draft.counterevidenceIds]),
          ...evidenceFor(validation.evidence, used)].map(({ source }) => source);
        if (target) ranges.push(target.source);
        for (const range of ranges) {
          if (await isCurrent(range)) continue;
          item.status = 'stale';
          item.reason = 'Previously reviewed source changed or is unavailable: ' + range.path;
          const id = stableId('feedback', ['stale_coverage', item.id, range]);
          if (!feedback.has(id)) feedback.set(id, { id, kind: 'coverage_gap', status: 'pending',
            taskId: task.id, candidateId: item.id, note: item.reason, recordIds: [task.action.targetId] });
          break;
        }
      }
    }
    for (const item of feedback.values()) {
      if (item.resolutionEvidence?.length && !(await Promise.all(item.resolutionEvidence.map(isCurrent))).every(Boolean)) {
        recordFeedback(item, 'unresolved', 'Source evidence for the recorded answer changed or is unavailable.');
      }
    }
  }

  function coverage(task: AuditTask): State['coverage'][number]['status'] {
    if (task.status === 'pending') return 'unplanned';
    if (task.status === 'in_progress' || task.status === 'blocked') return task.status;
    const latest = task.attempts.findLast(({ supplementInputs }) => !supplementInputs)?.detection;
    return latest && ['no_issue_observed', 'suspected_violation'].includes(latest.assessment.status) && !latest.unresolved.length
      && task.candidates.every(({ status }) => status === 'supported' || status === 'refuted') ? 'evaluated' : 'needs_evidence';
  }

  function describeTask(task: AuditTask) {
    const { action } = task;
    const target = getMap()?.records.find((record) => repositoryRecordId(record) === action.targetId);
    return { id: task.id, targetId: action.targetId, module: target?.subject ?? action.target?.source.path ?? action.targetId,
      goalId: action.goalId, direction: goals.find(({ id }) => id === action.goalId)?.title,
      priority: action.priority ?? 'normal', question: action.question, status: task.status, coverage: coverage(task), reason: task.reason };
  }

  function describeCandidate(item: Candidate) {
    return { candidateId: item.id, taskId: item.attempt.detection.taskId, candidateIndex: item.index,
      attempt: item.versions.at(-1)!.attempt, versions: item.versions, claim: candidateDraft(item).claim, status: item.status, reason: item.reason,
      summary: item.validation?.summary, scope: item.validation?.scope };
  }

  return { tasks, feedback, applyTask, applyRepositoryAnswer, strategySignals, runBatch, checkFindings, hasWork, targets,
    describeTask, describeCandidate, coverage, recordFeedback };
}
