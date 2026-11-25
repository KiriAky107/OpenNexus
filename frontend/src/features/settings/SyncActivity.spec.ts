// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import type { SyncActivity as Activity } from '@/contracts/sync'
import { appLocale } from '@/i18n'
import SyncActivity from './SyncActivity.vue'
import { syncError } from './syncPresentation'
it('distinguishes received, confirmed and resumed bytes from completed cycles', async () => {
  const activity: Activity = { running: true, phase: 'pull', uploaded_revisions: 0, received_revisions: 2, started_at: 100, finished_at: null, transfer: { direction: 'download', path: 'experiments/课程.py', total_bytes: 10, bytes_done: 5, resumed_bytes: 0, transferred_bytes: 5, phase: 'receiving' } }
  const wrapper = mount(SyncActivity, { props: { activity, lastSuccess: 90 } })
  expect(wrapper.text()).toContain('尚待完整校验'); expect(wrapper.get('progress').attributes('value')).toBe('5')
  await wrapper.setProps({ activity: { ...activity, phase: 'push', transfer: { ...activity.transfer!, direction: 'upload', phase: 'sending', resumed_bytes: 4, transferred_bytes: 1 } } })
  expect(wrapper.text()).toContain('服务端已确认'); expect(wrapper.text()).toContain('恢复已确认偏移 4 B')
  await wrapper.setProps({ activity: { ...activity, phase: 'cancelled', running: false } })
  expect(wrapper.text()).toContain('本轮已停止'); expect(wrapper.text()).toContain('一轮成功不表示队列已清空')
  wrapper.unmount()
})
it('maps actionable errors without reflecting arbitrary response strings', () => {
  expect(syncError('QUOTA_EXCEEDED')).toContain('配额不足')
  expect(syncError('CREDENTIALS_LOCKED')).toContain('解锁')
  expect(syncError('PROTOCOL_INCOMPATIBLE')).toContain('协议不兼容')
  expect(syncError('unexpected private-token text')).not.toContain('private-token')
})
it('guides local session expiry to refresh and server expiry to sign-in', () => {
  const previousLocale = appLocale.value
  try {
    appLocale.value = 'zh-CN'
    expect(syncError('SYNC_SESSION_EXPIRED')).toBe('本机同步会话已过期。请在「同步账户」中选择「刷新会话」。 (SYNC_SESSION_EXPIRED)')
    expect(syncError('SESSION_EXPIRED')).toContain('请重新登录')
    appLocale.value = 'en'
    expect(syncError('SYNC_SESSION_EXPIRED')).toBe('This device’s sync session has expired. Open Sync account and select Refresh session. (SYNC_SESSION_EXPIRED)')
    expect(syncError('SESSION_EXPIRED')).toContain('Sign in again')
  } finally {
    appLocale.value = previousLocale
  }
})
it('guides device ownership errors to read-only queue checks in both languages', () => {
  const previousLocale = appLocale.value
  try {
    appLocale.value = 'zh-CN'
    expect(syncError('SYNC_OPERATION_DEVICE_CHANGED')).toBe('这项待续传操作属于原设备身份，当前登录无法继续。请先只读查询队列与原记录。 (SYNC_OPERATION_DEVICE_CHANGED)')
    expect(syncError('SYNC_OPERATION_DEVICE_UNKNOWN')).toBe('无法确认这项待续传操作的原设备身份。请先只读查询队列与原记录。 (SYNC_OPERATION_DEVICE_UNKNOWN)')
    appLocale.value = 'en'
    expect(syncError('SYNC_OPERATION_DEVICE_CHANGED')).toBe('This transfer belongs to the original device identity. The current sign-in cannot resume it. Read the queue and original records. (SYNC_OPERATION_DEVICE_CHANGED)')
    expect(syncError('SYNC_OPERATION_DEVICE_UNKNOWN')).toBe('The original device identity for this transfer could not be confirmed. Read the queue and original records. (SYNC_OPERATION_DEVICE_UNKNOWN)')
  } finally {
    appLocale.value = previousLocale
  }
})

it('guides rate-limited sync to read original records before continuing manually', () => {
  const previousLocale = appLocale.value
  try {
    appLocale.value = 'zh-CN'
    expect(syncError(new Error('RATE_LIMITED'))).toBe('同步请求过于频繁。请稍后只读查询队列与原记录，再手动继续同步。 (RATE_LIMITED)')
    appLocale.value = 'en'
    expect(syncError('RATE_LIMITED')).toBe('Too many sync requests. Wait a moment, then read the queue and original records before continuing sync manually. (RATE_LIMITED)')
  } finally {
    appLocale.value = previousLocale
  }
})
