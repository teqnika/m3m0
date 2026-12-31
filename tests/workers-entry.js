// テスト用の入口。Workers AI は手元で動かず、使うと課金の対象にもなるため、決まった答えを返すものに替える
import worker, { Memos as Base } from '../worker/worker.js';

const AI = {
  async run(model, input) {
    const text = input.messages.at(-1).content;
    if (text.includes('LIMIT')) throw new Error('3036: You have used up your daily free allocation of 10,000 neurons.');
    if (text.includes('BROKEN')) return { choices: [] };
    return { choices: [{ message: { content: `${model}\n${text}` }, finish_reason: 'stop' }] };
  },
};
export class Memos extends Base { constructor(ctx, env) { super(ctx, { ...env, AI }); } }
// Cloudflare Access の代わり。クッキー test-user のメールアドレスでサインインしていることにする。なければ、そのまま渡す
export default {
  fetch(req, env, ctx) {
    const user = req.headers.get('cookie')?.match(/test-user=([^;]*)/)?.[1];
    return worker.fetch(req, env, user === undefined ? ctx : { access: { getIdentity: async () => ({ email: decodeURIComponent(user) || undefined }) } });
  },
};
