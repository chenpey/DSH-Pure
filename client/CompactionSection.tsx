/**
 * Per-model contextual-compaction threshold table (`CompactionSection.tsx`).
 *
 * Rendered twice by `RoleModelSettings.tsx`:
 *  - `scope="core"` inside the 核心场景 area: every compactable catalog model
 *    (the main session and `inherit` roles can run any of them) plus the core
 *    roles' concrete models and explicit overrides;
 *  - `scope="aux"` inside the 辅助角色 area: the aux roles' own direct/route
 *    models, with the models shared with the core table through `inherit`
 *    folded into a collapsed `<details class="easydev-compaction-shared">` so
 *    they can still be edited right there without duplicating the whole table.
 *
 * Both tables edit the same `config.compaction.modelPolicies` records under the
 * same `compaction.<provider>/<model>` draft keys, so values stay in sync.
 * The recommended value (derived from the model's context window) is the
 * default effective threshold; only user overrides are persisted.
 */
import React from 'react'
import {
  MIN_THRESHOLD_PERCENT,
  MAX_THRESHOLD_PERCENT,
  formatTokenCount,
  ratioToPercent,
  thresholdTokensFor,
} from '../plugin/lib/compaction-policy.js'
import { compactionDraftKey } from './numeric-drafts.js'
import type { CompactionRow } from './dsh-model-helpers.ts'

const SCOPE_NOTE = '按模型（provider/model）全局生效，所有使用该模型的角色与主会话共用同一阈值；保存后对新会话生效，进行中的会话保持旧阈值。'
const AGY_ONLY_NOTE = '当前辅助角色均使用 Antigravity (agy)，上下文压缩由 agy 宿主管理。'
const NO_WINDOW_NOTE = '缺少窗口信息或窗口 ≤ 64K，沿用预设默认 68%'
const INACTIVE_OVERRIDE_NOTE = '已保存的自定义值未生效'
const OUT_OF_CATALOG_NOTE = '不在当前模型目录（恢复上线后按此阈值生效）'

export interface CompactionSectionProps {
  scope: 'core' | 'aux'
  rows: CompactionRow[]
  /** Models without a usable window: shown read-only with an explanation. */
  readOnlyRows?: CompactionRow[]
  /** Aux only: models shared with the core table through `inherit`. */
  sharedRows?: CompactionRow[]
  sharedOverrideCount?: number
  /** Aux only: every aux role uses agy, so DSH compaction does not apply. */
  allAgy?: boolean
  numericDrafts: Record<string, string>
  numericInvalid: (key: string) => boolean
  onDraftChange: (provider: string, model: string, raw: string) => void
  onResetRecommended: (provider: string, model: string) => void
}

interface RowProps {
  row: CompactionRow
  numericDrafts: Record<string, string>
  numericInvalid: (key: string) => boolean
  onDraftChange: (provider: string, model: string, raw: string) => void
  onResetRecommended: (provider: string, model: string) => void
}

function CompactionRowView({ row, numericDrafts, numericInvalid, onDraftChange, onResetRecommended }: RowProps) {
  const key = compactionDraftKey(row.provider, row.model)
  const effectivePercent = ratioToPercent(row.effectiveRatio)
  const recommendedPercent = row.recommendedRatio === null ? null : ratioToPercent(row.recommendedRatio)
  // Only an override that is actually effective counts as 「已自定义」: a stored
  // override on a catalog model without a usable window is never materialized.
  const custom = row.overrideRatio !== null
    && row.overrideRatio !== row.recommendedRatio
    && (row.editable || !row.inCatalog)
  const triggerTokens = row.editable ? thresholdTokensFor(row.window, row.effectiveRatio) : null
  return (
    <div className="easydev-compaction-row" data-compaction-row={`${row.provider}/${row.model}`}>
      <div className="easydev-compaction-model">
        <span className="easydev-compaction-name">{`${row.modelName} · ${row.provider}/${row.model}`}</span>
        {row.roles.length > 0 && (
          <span className="easydev-compaction-roles">{row.roles.join(' / ')}</span>
        )}
      </div>
      {row.editable ? (
        <div className="easydev-compaction-control">
          <input
            className="easydev-input easydev-compaction-input"
            type="number"
            min={MIN_THRESHOLD_PERCENT}
            max={MAX_THRESHOLD_PERCENT}
            step={1}
            aria-label={`上下文压缩阈值 ${row.provider}/${row.model}`}
            aria-invalid={numericInvalid(key)}
            value={numericDrafts[key] ?? String(effectivePercent)}
            onChange={e => onDraftChange(row.provider, row.model, e.target.value)}
          />
          <span className="easydev-compaction-percent" aria-hidden="true">%</span>
          <button
            type="button"
            className="easydev-btn easydev-btn--link easydev-compaction-reset"
            disabled={row.overrideRatio === null}
            title="移除自定义覆盖，恢复按模型窗口推导的推荐值"
            onClick={() => onResetRecommended(row.provider, row.model)}
          >
            恢复推荐
          </button>
        </div>
      ) : (
        <div className="easydev-compaction-control">
          <span className="easydev-compaction-static">{`${effectivePercent}%`}</span>
          {/* A read-only row can still carry a stored override (catalog model
              without a usable window, or an out-of-catalog provider): it must
              stay removable even though it cannot be edited here. */}
          {row.overrideRatio !== null && (
            <button
              type="button"
              className="easydev-btn easydev-btn--link easydev-compaction-reset"
              title="移除已保存的自定义覆盖"
              onClick={() => onResetRecommended(row.provider, row.model)}
            >
              移除覆盖
            </button>
          )}
        </div>
      )}
      <div className="easydev-compaction-meta">
        {row.window !== null && (
          <span className="easydev-compaction-window">{`窗口 ${formatTokenCount(row.window)}`}</span>
        )}
        {triggerTokens !== null && (
          <span className="easydev-compaction-trigger">{`触发点 ≈ ${formatTokenCount(triggerTokens)} tokens`}</span>
        )}
        {recommendedPercent !== null && (
          <span className="easydev-compaction-recommended">{`推荐 ${recommendedPercent}%`}</span>
        )}
        {custom && <span className="easydev-compaction-custom">已自定义</span>}
        {/* Out-of-catalog overrides are materialized as-is (they take effect once
            the provider returns); catalog rows without a usable window fall back
            to 68% and any stored override stays inactive. */}
        {!row.editable && row.overrideRatio !== null && !row.inCatalog && (
          <span className="easydev-compaction-out-of-catalog">{OUT_OF_CATALOG_NOTE}</span>
        )}
        {!row.editable && (row.inCatalog || row.overrideRatio === null) && (
          <span className="easydev-compaction-no-window">{NO_WINDOW_NOTE}</span>
        )}
        {!row.editable && row.inCatalog && row.overrideRatio !== null && (
          <span className="easydev-compaction-no-window">{INACTIVE_OVERRIDE_NOTE}</span>
        )}
      </div>
    </div>
  )
}

export function CompactionSection({
  scope,
  rows,
  readOnlyRows = [],
  sharedRows = [],
  sharedOverrideCount = 0,
  allAgy = false,
  numericDrafts,
  numericInvalid,
  onDraftChange,
  onResetRecommended,
}: CompactionSectionProps) {
  const rowProps = { numericDrafts, numericInvalid, onDraftChange, onResetRecommended }
  return (
    <section className="easydev-compaction" data-compaction-scope={scope}>
      <p className="easydev-compaction-note">{SCOPE_NOTE}</p>
      {allAgy && <p className="easydev-compaction-agy">{AGY_ONLY_NOTE}</p>}
      {rows.length > 0 && (
        <div className="easydev-compaction-rows">
          {rows.map(row => <CompactionRowView key={`${row.provider}/${row.model}`} row={row} {...rowProps} />)}
        </div>
      )}
      {readOnlyRows.length > 0 && (
        <div className="easydev-compaction-readonly">
          {readOnlyRows.map(row => <CompactionRowView key={`${row.provider}/${row.model}`} row={row} {...rowProps} />)}
        </div>
      )}
      {sharedRows.length > 0 && (
        <details className="easydev-compaction-shared">
          <summary className="easydev-compaction-shared-summary">
            {`与核心场景共用同一批模型阈值（共 ${sharedRows.length} 个，已自定义 ${sharedOverrideCount} 个），展开可在此直接修改`}
          </summary>
          <div className="easydev-compaction-rows">
            {sharedRows.map(row => <CompactionRowView key={`${row.provider}/${row.model}`} row={row} {...rowProps} />)}
          </div>
        </details>
      )}
    </section>
  )
}
