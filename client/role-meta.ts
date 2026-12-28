/**
 * Shared EasyDev role metadata (`role-meta.ts`).
 *
 * Single source for the 7 config profiles' labels, descriptions and grouping.
 * All 7 roles support every provider (`inherit` / `auto` / `agy` / DSH provider ids).
 * Both surfaces read it: the Plugins-page settings card (`RoleModelSettings.tsx`)
 * and the session audit table (`ContextAuditPanel.tsx`), so a role is named
 * identically in both.
 */

export interface RoleMeta {
  key: string
  label: string
  desc: string
  core: boolean
}

export const ROLE_META: readonly RoleMeta[] = [
  { key: 'design', label: '设计', desc: '架构与方案设计', core: true },
  { key: 'designReview', label: '设计审查', desc: '评审设计文档与契约', core: true },
  { key: 'dev', label: '开发', desc: '编码实现与测试', core: true },
  { key: 'review', label: '开发审查', desc: '审查实现与代码终审', core: true },
  { key: 'standaloneReview', label: '独立审查', desc: '用户单独发起的审查（审已有 diff / PR / 存量代码，不绑定本会话开发闭环）', core: true },
  { key: 'scout', label: '侦察', desc: '本地只读快速侦察', core: false },
  { key: 'research', label: '调研', desc: '只读联网深度调研', core: false },
]

/** Display label for a role key; unknown keys fall back to the raw key. */
export function roleLabel(role: string): string {
  return ROLE_META.find(meta => meta.key === role)?.label ?? role
}
