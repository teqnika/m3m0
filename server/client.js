/* サーバー版の保存先。server.js が m3m0.html の保存層の前に差し込む。単体版には入らない */
{
const $=i=>document.getElementById(i),ver=p=>p.e||p.t;
let cache=null,rev=-1,skip=false,changed=()=>{},es=null,retry;
const status=ok=>$('usage').textContent=`Storage: Server (${ok?'connected':'offline'})`;
async function call(path,data){
  let r;
  // manual: Cloudflare のサインインの期限が切れると、サインイン画面に転送される。追わずに、つながらないときと同じ扱いにする
  try{r=await fetch(path,{redirect:'manual',...(data&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})})}catch{throw{code:'offline'}}
  let j;try{j=await r.json()}catch{throw{code:'offline'}}
  if(!r.ok)throw{code:typeof j?.code==='string'?j.code:'offline'};
  return j;
}
const list=()=>[...cache.values()];
async function all(){
  if(skip){skip=false;return list()} // 直前の保存の結果は手元にある
  try{
    const j=await call('/api/posts');
    if(j.rev>=rev){rev=j.rev;cache=new Map(j.posts.map(p=>[p.id,p]))} // 待つ間に保存した分を、古い結果で消さない
  }catch(e){if(!cache)throw e} // 一度読めていれば、つながらない間も手元の内容を表示する
  return list();
}
async function put(day,posts){
  const base={};for(const id of Object.keys(posts)){const p=cache?.get(id);if(p)base[id]=ver(p)}
  let j;
  try{j=await call('/api/posts',{day,posts,base})}catch(e){if(e.code==='conflict')changed();throw e}
  for(const[id,p]of Object.entries(posts))p?cache.set(id,{...p,id,day}):cache.delete(id);
  if(j.rev===rev+1){rev=j.rev;skip=true} // 番号が飛んでいたら、ほかの端末の変更もあるので読み直す
}
const merge=async posts=>(await call('/api/restore',{posts})).n;
// ほかの端末での変更を受け取る。同時に使える接続の数に限りがあるため、見えていないタブでは切る
function listen(){
  clearTimeout(retry);
  if(document.hidden){es?.close();es=null;return}
  if(es&&es.readyState!==EventSource.CLOSED)return;
  es=new EventSource('/api/events');
  es.onmessage=e=>{status(true);if(+e.data!==rev)changed()};
  es.onerror=()=>{status(false);if(es?.readyState===EventSource.CLOSED)retry=setTimeout(listen,10000)};
}
document.addEventListener('visibilitychange',listen);
$('usage').textContent='Storage: Server (connecting…)';
m3m0.store={all,put,merge,watch(f){changed=f;listen()}};
}
