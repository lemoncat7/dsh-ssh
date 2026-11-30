// Optional host integration: run with the installed native userQuestions service.
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { askNativeAuthorization } from '../lib/authorization-question.js'
const { default: UserQuestions } = await import(process.env.DSH_NATIVE_QUESTIONS_MODULE ?? '@deepseek-ai/dsh-user-questions')
const ctx = new Context()
const agent = { id: 'ssh-native-test', session: { id: 'ssh-native-test', header: {} } }
ctx.provide('agents', { get: id => id === agent.id ? agent : undefined, roots: () => [agent] })
const runtime = ctx.plugin(UserQuestions)
await runtime
try {
  const signal = new AbortController().signal
  for (const [selected, expected] of [['挂载到当前会话', 'mount'], ['临时授权本次任务', 'temporary'], ['取消', 'cancel']]) {
    const stop = ctx.on('user-questions/request', async request => {
      assert.equal(request.agent, agent)
      assert.ok(request.questions[0].detail.includes('Synthetic host'))
      return { answers: [{ id: request.questions[0].id, selected: [selected] }] }
    })
    try { assert.equal(await askNativeAuthorization(ctx.userQuestions, agent, 'Synthetic host; inspect disk', signal), expected) }
    finally { stop() }
  }
  assert.equal(await askNativeAuthorization(ctx.userQuestions, agent, 'Synthetic host', signal), undefined, 'No provider returns the numbered message flow')
  await assert.rejects(askNativeAuthorization(ctx.userQuestions, { ...agent }, 'Synthetic host', signal), error => error.code === 'CALLER_NOT_LIVE')
  console.log('PASS: native host question service validates live owner and returns mount/temporary/cancel; no provider falls back')
} finally { await runtime.dispose() }
