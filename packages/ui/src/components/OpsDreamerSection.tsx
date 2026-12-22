import React from 'react'
import type { DreamTaskName, MagicMemoryOverview } from '@magic-memory/core/types'
import type { MagicMemoryLocaleKey, TranslateFn } from '../locales.js'
import {
  formatLatencyMs,
  formatShortTime,
  getDreamFailureClassLabel,
  getDreamTaskLabel,
} from './ui-helpers.js'

const STATUS_BADGE: Readonly<Record<string, string>> = {
  success: 'dmm-badge dmm-badge-ok',
  failed: 'dmm-badge dmm-badge-danger',
  skipped: 'dmm-badge dmm-badge-warn',
}

export interface OpsDreamerSectionProps {
  overview: MagicMemoryOverview
  projectNamesById: ReadonlyMap<string, string>
  runningTask: string | null
  t: TranslateFn
  onRunDream: (taskName?: DreamTaskName, allProjects?: boolean) => void
}

export function OpsDreamerSection({
  overview,
  projectNamesById,
  runningTask,
  t,
  onRunDream,
}: OpsDreamerSectionProps): React.ReactElement {
  return (
    <>
      <div className="dmm-section-head">
        <div className="dmm-row">
          <h3 className="dmm-section-title">{t('dreamer.title')}</h3>
          <span className={overview.dreamerEnabled ? 'dmm-badge dmm-badge-ok' : 'dmm-badge dmm-badge-warn'}>
            {overview.dreamerEnabled ? t('dreamer.enabled') : t('dreamer.disabled')}
          </span>
        </div>
        <div className="dmm-row">
          <button type="button" className="dmm-btn dmm-btn-sm" disabled={runningTask !== null} onClick={() => onRunDream('audit', true)}>
            {runningTask === 'AUDIT_ALL' ? t('dreamer.running') : t('dreamer.auditAll')}
          </button>
          <button type="button" className="dmm-btn dmm-btn-sm dmm-btn-primary" disabled={runningTask !== null} onClick={() => onRunDream()}>
            {runningTask === 'ALL' ? t('dreamer.running') : t('dreamer.runAll')}
          </button>
        </div>
      </div>

      <div className="dmm-dreamer-grid">
        {overview.dreamerTasks.map(task => (
          <div key={task.taskName} className="dmm-card" data-testid={`dreamer-task-${task.taskName}`}>
            <div className="dmm-row-between">
              <div className="dmm-row">
                <span className="dmm-card-title">{getDreamTaskLabel(t, task.taskName)}</span>
                <span className="dmm-badge dmm-badge-mono">{task.taskName}</span>
              </div>
              <button type="button" className="dmm-btn dmm-btn-sm" disabled={runningTask !== null} onClick={() => onRunDream(task.taskName)}>
                {runningTask === task.taskName ? t('dreamer.running') : t('dreamer.runOne')}
              </button>
            </div>
            <div className="dmm-meta">
              <span>{t('dreamer.backlog', { count: task.backlogCount })}</span>
              <span>{task.intervalMinutes > 0 ? t('dreamer.interval', { minutes: task.intervalMinutes }) : t('dreamer.intervalOff')}</span>
              <span>{t('dreamer.lastRun', { time: task.lastRunAt ? formatShortTime(task.lastRunAt, t) : t('dreamer.never') })}</span>
              {task.nextDueAt !== null && (
                <span data-testid={`dreamer-next-due-${task.taskName}`}>
                  {t('dreamer.nextDue', { time: formatShortTime(task.nextDueAt, t) })}
                </span>
              )}
              <span className={STATUS_BADGE[task.lastStatus] ?? 'dmm-badge'}>{t(`dreamer.status.${task.lastStatus}` as MagicMemoryLocaleKey)}</span>
              {task.consecutiveFailures > 0 && <span className="dmm-badge dmm-badge-danger">{t('dreamer.failures', { count: task.consecutiveFailures })}</span>}
            </div>
            {task.lastError && <div className="dmm-error-text">{task.lastError}</div>}
          </div>
        ))}
      </div>

      {overview.recentDreamRuns.length > 0 && (
        <div className="dmm-stack" style={{ gap: 8 }} data-testid="dreamer-recent-runs">
          <h4 className="dmm-label" style={{ margin: 0 }}>{t('dreamer.recentRuns')}</h4>
          {overview.recentDreamRuns.slice(0, 8).map(run => {
            const projectLabel = projectNamesById.get(run.projectId) ?? run.projectId
            return (
              <div key={run.id} className="dmm-card dmm-card-muted" data-testid={`dreamer-run-${run.id}`}>
                <div className="dmm-row-between">
                  <div className="dmm-row">
                    <span className="dmm-badge dmm-badge-accent">{getDreamTaskLabel(t, run.taskName)}</span>
                    <span className={STATUS_BADGE[run.status] ?? 'dmm-badge'}>{t(`dreamer.status.${run.status}` as MagicMemoryLocaleKey)}</span>
                    <span className="dmm-badge">{t(`dreamer.trigger.${run.trigger}` as MagicMemoryLocaleKey)}</span>
                    {run.failureClass && (
                      <span className="dmm-badge dmm-badge-danger" data-testid="dreamer-failure-class">
                        {getDreamFailureClassLabel(t, run.failureClass)}
                      </span>
                    )}
                  </div>
                  <div className="dmm-meta">
                    <span data-testid="dreamer-run-started">{t('dreamer.startedAt', { time: formatShortTime(run.startedAt, t) })}</span>
                    <span>{formatLatencyMs(run.durationMs)}</span>
                  </div>
                </div>
                <div className="dmm-card-content">{run.errorMessage ?? run.summary}</div>
                <div className="dmm-meta">
                  <span>{t('dreamer.runStats', { processed: run.itemsProcessed, mutations: run.mutationsApplied })}</span>
                  <span className="dmm-meta-files" title={run.projectId} data-testid="dreamer-run-project">{projectLabel}</span>
                  {run.modelUsed && <span className="dmm-meta-files">{run.modelUsed}</span>}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
