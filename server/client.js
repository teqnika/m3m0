/* サーバー版の保存先。page.js が m3m0.html の保存層の前に差し込む。単体版には入らない */
{
const $=i=>document.getElementById(i),ver=p=>p.e||p.t;
let user,titles={},cache=null,rev=-1,skip=false,out=false,changed=()=>{},es=null,retry,late;
function status(ok){
  if(ok)out=false;
  $('usage').textContent=`Storage: Server (${ok?'connected':out?'signed out':'offline'})`;
  if(out)$('usage').append(' ',signIn());
  // 幅の狭い画面では #usage がメニューの中にあるため、入力欄の上にも出す。すぐにつながり直すときは出さない
  if(ok||out){clearTimeout(late);late=0;$('net').hidden=ok}
  if(out)$('net').replaceChildren('Signed out ',signIn());
  else if(!ok)late||=setTimeout(()=>{$('net').textContent='Offline. Reconnecting…';$('net').hidden=false},3000);
}
// ホーム画面から開いたときは、ブラウザの再読み込みのボタンがない
function signIn(){
  const b=document.createElement('button');b.type='button';b.className='link';b.textContent='Sign in';b.onclick=()=>location.reload();
  return b;
}
// Cloudflare のサインインの期限が切れると、サインイン画面に転送される。追わずに、サインインのボタンを表示する。
// Cloudflare の Managed OAuth を使うと、転送の代わりに 401 が返ることがある
function expired(r){
  if(r.type!=='opaqueredirect'&&r.status!==401)return false;
  out=true;clearTimeout(retry);es?.close();es=null;status(false);
  return true;
}
// AI からメモを追加するとき（Workers 版）に、この端末と同じ日付と時刻を付けるために送る
const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone||'';
async function call(path,data){
  let r;
  try{r=await fetch(path,{redirect:'manual',...(data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...data,user})}:{headers:{'M3M0-Time-Zone':zone()}})})}catch{throw{code:'offline'}}
  if(expired(r))throw{code:'signed_out'};
  let j;try{j=await r.json()}catch{throw{code:'offline'}}
  if(j?.code==='user_changed')changed(); // 別のタブで、別のユーザーとしてサインインし直した。そのユーザーのメモを読み直す
  if(out){status(true);listen()} // 別のタブでサインインし直した
  if(!r.ok)throw{code:typeof j?.code==='string'?j.code:'offline'};
  return j;
}
const list=()=>[...cache.values()];
async function all(){
  if(skip){skip=false;return list()} // 直前の保存の結果は手元にある
  try{
    const j=await call('/api/posts');
    m3m0.store.ai=!!j.ai;
    const u=typeof j.user==='string'?j.user:'';
    if(u!==user){
      const first=user===undefined;
      m3m0.store.user=user=u;cache=null;rev=-1;
      $('who').textContent=u&&`Signed in as ${u}`;$('who').hidden=!u;
      if(!first){es?.close();es=null;listen()} // 通知も、今のユーザーのものに切り替える
    }
    if(j.rev>=rev){rev=j.rev;titles=j.titles;cache=new Map(j.posts.map(p=>[p.id,p]))} // 待つ間に保存した分を、古い結果で消さない
  }catch(e){if(!cache)throw e} // 一度読めていれば、つながらない間も手元の内容を表示する
  return list();
}
async function put(day,posts){
  const base={};for(const id of Object.keys(posts)){const p=cache?.get(id);if(p)base[id]=ver(p)}
  let j;
  try{j=await call('/api/posts',{day,posts,base})}catch(e){if(e.code==='conflict')changed();throw e}
  for(const[id,p]of Object.entries(posts)){
    if(!p){cache.delete(id);continue}
    const{u:_,...o}=p,old=cache.get(id),u=old?old.u:p.u||user; // 投稿者。サーバーが記録するものと同じ
    cache.set(id,{...o,...(u&&{u}),id,day});
  }
  if(j.rev===rev+1){rev=j.rev;skip=true} // 番号が飛んでいたら、ほかの端末の変更もあるので読み直す
}
// 復元。サーバーが1回に受け取れる量に限りがあるため、大きいときは分けて送る。途中で失敗しても、もう一度復元すれば続きから入る
async function merge(posts){
  let n=0,part=[],size=0;
  const send=async()=>{n+=(await call('/api/restore',{posts:part})).n;part=[];size=0};
  for(const p of posts){
    const s=JSON.stringify(p).length;
    if(part.length&&size+s>2e6)await send();
    part.push(p);size+=s;
  }
  if(part.length||!n)await send();
  return n;
}
// 画像。1枚ずつ送る。送った画像は、メモに使われるまで1日だけサーバーに残る
async function addImages(list){
  const{b64}=m3m0.util;
  for(const{id,data,small}of list)await call('/api/images',{images:[{id,data:await b64(data),small:await b64(small)}]});
}
const imagesDone=()=>call('/api/images',{images:[],done:true}); // 復元で画像を足し終えたことを、ほかの端末に知らせる
async function image(id,small){
  let r;
  try{r=await fetch(`/api/images/${id}${small?'/small':''}`,{redirect:'manual'})}catch{throw{code:'offline'}}
  if(expired(r))throw{code:'signed_out'};
  if(!r.ok)throw{code:r.status===404?'not_found':'offline'};
  try{return await r.blob()}catch{throw{code:'offline'}}
}
// ほかの端末での変更を受け取る。同時に使える接続の数に限りがあるため、見えていないタブでは切る
function listen(){
  clearTimeout(retry);
  if(document.hidden){es?.close();es=null;return}
  if(es&&es.readyState!==EventSource.CLOSED)return;
  es=new EventSource('/api/events');
  es.onmessage=e=>{status(true);if(+e.data!==rev)changed()};
  es.onerror=()=>{status(false);fetch('/',{redirect:'manual'}).then(r=>{if(!expired(r))r.body?.cancel()}).catch(()=>{});if(es?.readyState===EventSource.CLOSED)retry=setTimeout(listen,10000)};
}
document.addEventListener('visibilitychange',listen);
$('usage').textContent='Storage: Server (connecting…)';
m3m0.store={title:u=>Object.hasOwn(titles,u)?titles[u]:'',all,put,merge,addImages,imagesDone,image,missing:async()=>(await call('/api/images')).missing,ai:false,summarize:async day=>(await call('/api/summary',{day})).text,watch(f){changed=f;listen()}};
}
