// Private Prepkram adapter for xAI's Responses API. No secrets in front-end assets.
const LIMIT = 64 * 1024;
export const XAI_ENDPOINT = 'https://api.x.ai/v1/responses';
const secretEqual = (a,b) => {
  if (a.length !== b.length) return false;
  let diff=0;
  for (let i=0;i<a.length;i++) diff |= a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
};
async function readJson(request){
  if(!request.body) throw new Error('missing body');
  const reader=request.body.getReader(), decoder=new TextDecoder();
  let size=0, raw='';
  try {
    while(true){
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>LIMIT){await reader.cancel();throw new RangeError('body too large')}
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
    return JSON.parse(raw);
  } finally {reader.releaseLock()}
}
function validPayload(p){
  return p&&typeof p.system==='string'&&p.system.length>0&&p.system.length<=45000&&Array.isArray(p.messages)&&p.messages.length>0&&p.messages.length<=12&&p.messages.every(m=>m&&['user','assistant'].includes(m.role)&&typeof m.content==='string'&&m.content.length>0&&m.content.length<=16000)&&p.messages.at(-1).role==='user';
}
function responseText(data){
  if(data?.status!=='completed'||!Array.isArray(data.output))return '';
  return data.output.filter(m=>m.type==='message'&&m.role==='assistant').flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(c=>c.type==='output_text'&&typeof c.text==='string').map(c=>c.text).join('');
}
export async function handle(request,env,upstreamFetch=fetch){
  const origin=request.headers.get('origin'), allowed=env.ALLOWED_ORIGIN||'https://aditya454760.github.io';
  const cors=origin===allowed?{'access-control-allow-origin':allowed,'vary':'Origin'}:{'vary':'Origin'};
  const reply=(status,data)=>new Response(JSON.stringify(data),{status,headers:{...cors,'content-type':'application/json','cache-control':'no-store'}});
  if(new URL(request.url).pathname!=='/grok')return reply(404,{error:'Not found'});
  if(origin!==allowed)return reply(403,{error:'Forbidden origin'});
  if(request.method==='OPTIONS') return new Response(null,{status:204,headers:{...cors,'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'Authorization, Content-Type','access-control-max-age':'600'}});
  if(request.method!=='POST')return reply(405,{error:'Method not allowed'});
  if(typeof env.XAI_API_KEY!=='string'||!env.XAI_API_KEY||typeof env.PREPKRAM_PROXY_TOKEN!=='string'||env.PREPKRAM_PROXY_TOKEN.length<32)return reply(503,{error:'Proxy is not configured'});
  const received=request.headers.get('authorization')||'';
  if(!secretEqual(received,'Bearer '+env.PREPKRAM_PROXY_TOKEN))return reply(401,{error:'Invalid access token'});
  if(!(request.headers.get('content-type')||'').toLowerCase().startsWith('application/json'))return reply(415,{error:'JSON required'});
  let body;
  try {body=await readJson(request)}catch(e){return reply(e instanceof RangeError?413:400,{error:'Invalid request body'})}
  if(!validPayload(body))return reply(400,{error:'Invalid conversation'});
  const input=[{role:'system',content:body.system},...body.messages.map(({role,content})=>({role,content}))];
  const ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),50000);
  try {
    const result=await upstreamFetch(XAI_ENDPOINT,{method:'POST',signal:ctl.signal,redirect:'error',headers:{'content-type':'application/json','authorization':'Bearer '+env.XAI_API_KEY},body:JSON.stringify({model:env.XAI_MODEL||'grok-4.7',input,store:false,max_output_tokens:1600})});
    if(!result.ok){
      // Never relay upstream bodies, credentials, or billing details. No automatic paid retries.
      return reply(result.status===429?429:result.status>=500?503:502,{error:'xAI request failed'});
    }
    const text=responseText(await result.json());
    let parsed;
    try{parsed=JSON.parse(text.trim().replace(/^\`\`\`(?:json)?\s*/i,'').replace(/\s*\`\`\`$/,''))}catch(e){return reply(502,{error:'Invalid xAI reply'})}
    if(!parsed||typeof parsed.reply!=='string'||!Array.isArray(parsed.actions))return reply(502,{error:'Invalid xAI reply'});
    return reply(200,{text:JSON.stringify({reply:parsed.reply,actions:parsed.actions})});
  }catch(e){return reply(e?.name==='AbortError'?504:502,{error:'xAI unavailable'})}
  finally{clearTimeout(timer)}
}
export default {fetch(request,env){return handle(request,env)}};
