/**
 * Status and warning alert banners for `RoleModelSettings.tsx`.
 */
import React from 'react'
import type { Notice } from './notice-timing.ts'
import type { UpdateCheckResult } from './types.ts'

/**
 * Update reminder from `update/check`; the settings page renders it above the
 * hero card (top of the tab), not among the status banners below the hero.
 */
export function UpdateBanner({ update }: { update: UpdateCheckResult | null }) {
  if (!update || !update.hasUpdate || !update.latest) return null
  return (
    <div className="easydev-alert easydev-alert--warn" role="status">
      <span>
        EasyDev 有新版本 {update.latest}（当前 {update.current}），在终端运行下面命令获取更新：
        <br />
        <code>dsh plugin --profile desktop exec easydev-update</code>
      </span>
    </div>
  )
}

export interface SettingsStatusBannersProps {
  error: string | null
  notice: Notice | null
  noticeFading: boolean
  invalidNumericKeys: string[]
  modelsError: string | null
  agyStatus: { available: boolean; models?: string[]; error?: string | null } | null
  hasConfig: boolean
  loading: boolean
  hasModels: boolean
  dshSelectionEnabled: boolean | null
  dshAuthorizedCount: number
  dshAuthorizedSource: string
  onRetry: () => void
}

export function SettingsStatusBanners({
  error,
  notice,
  noticeFading,
  invalidNumericKeys,
  modelsError,
  agyStatus,
  hasConfig,
  loading,
  hasModels,
  dshSelectionEnabled,
  dshAuthorizedCount,
  dshAuthorizedSource,
  onRetry,
}: SettingsStatusBannersProps) {
  return (
    <>
      {error && (
        <div className="easydev-alert easydev-alert--error" role="alert">
          <span>{error}</span>
          {!hasConfig && (
            <button type="button" className="easydev-btn easydev-btn--link" onClick={onRetry} disabled={loading}>重试</button>
          )}
        </div>
      )}
      {notice && (
        <div
          className={`easydev-alert easydev-alert--${notice.kind} easydev-alert--notice${noticeFading ? ' is-fading' : ''}`}
          role="status"
        >
          {notice.text}
        </div>
      )}
      {invalidNumericKeys.length > 0 && (
        <div className="easydev-alert easydev-alert--error" role="alert">
          存在未完成或非法的数字输入（{invalidNumericKeys.join('、')}），请修正后再保存。
        </div>
      )}
      {modelsError && (hasConfig || !error) && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          模型目录加载失败：{modelsError}。Antigravity (agy) 模型名仍可在卡片中手动填写。
        </div>
      )}
      {agyStatus && (agyStatus.available === false || agyStatus.error) && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          Antigravity（<code>agy models</code>）不可用：{agyStatus.error ?? '未安装或未登录'}。Antigravity (agy) 角色的模型名可手动填写。
        </div>
      )}
      {hasModels && dshSelectionEnabled === false && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          官方「子智能体」设置当前关闭了「允许 Agent 为子智能体选择模型」：DSH 子代理角色只能使用「与父 Agent 相同（inherit）」。到 插件 → 子智能体 开启并勾选模型后保存，再点「重新加载」即可在这里选择。
        </div>
      )}
      {hasModels && dshSelectionEnabled !== false && dshAuthorizedSource !== 'catalog_fallback' && dshAuthorizedCount === 0 && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          没有读取到已授权的子智能体模型（官方「子智能体」设置未开启或 Host 未提供授权列表）：DSH 子代理角色目前只能使用「与父 Agent 相同（inherit）」。模型目录中未授权的选项在下拉框里显示为不可选。
        </div>
      )}
      {dshAuthorizedSource === 'catalog_fallback' && (
        <div className="easydev-alert easydev-alert--warn" role="status">
          DSH 模型列表来自通用 modelCatalog，未经过 subagentModelSelection 授权校验，仅作预览；派发时仍会按授权白名单 fail-closed 拒绝，下拉框中全部按未授权处理。
        </div>
      )}
    </>
  )
}
