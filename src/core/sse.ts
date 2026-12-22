// Decode complete SSE frames, independent of TCP chunk boundaries.
export async function* sseData(body:ReadableStream<Uint8Array>):AsyncGenerator<string>{
 const reader=body.getReader();const dec=new TextDecoder();let pending='';
 function* frames(final=false):Generator<string>{
  while(true){const m=/\r?\n\r?\n/.exec(pending);if(!m)break;const frame=pending.slice(0,m.index);pending=pending.slice(m.index+m[0].length);const data=frame.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,''));if(data.length)yield data.join('\n');}
  if(final&&pending.trim())throw Error('Incomplete SSE frame');
 }
 try{while(true){const {done,value}=await reader.read();if(done)break;pending+=dec.decode(value,{stream:true});yield* frames();}pending+=dec.decode();yield* frames(true);}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export async function* chatDeltas(body:ReadableStream<Uint8Array>):AsyncGenerator<string>{
 let complete=false,content=false;
 for await(const data of sseData(body)){if(data.trim()==='[DONE]'){complete=true;break;}const parsed=JSON.parse(data);if(parsed.error)throw Error('Provider stream error');const choice=parsed.choices?.[0];if(choice?.finish_reason==='length'){complete=true;break;}if(choice?.finish_reason==='stop')complete=true;const text=choice?.delta?.content;if(typeof text==='string'&&text){content=true;yield text;}}
 if(!complete)throw Error('Stream ended without completion');if(!content)throw Error('Provider returned no spoken content');
}
