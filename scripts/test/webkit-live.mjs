// Three private Browser windows. Only the owned loopback page reports metrics.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir } from "node:fs/promises";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const [uid, variant] = process.argv.slice(2);
const appId = "org.appmage.Browser", exec = promisify(execFile);
const cli = async args => JSON.parse((await exec("os-cfg", [...args,"--uid",uid])).stdout);
const rpc = (id, params={}) => cli(["rpc","call",id,"--params-base64",Buffer.from(JSON.stringify(params)).toString("base64url")]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
const surfaces = () => cli(["ui","surfaces","--compact"]);
const hz = Number((await exec("getconf",["CLK_TCK"])).stdout);
async function sample() {
  let rssKiB=0, ticks=0, processes=0;
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = await readFile("/proc/"+name+"/status","utf8");
      if (!/^Name:\s+WebKit/m.test(status) || status.match(/^Uid:\s+(\d+)/m)?.[1]!==uid) continue;
      const stat = (await readFile("/proc/"+name+"/stat","utf8")).split(") ")[1].split(" ");
      ticks += Number(stat[11])+Number(stat[12]);
      rssKiB += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0);
      processes++;
    } catch (error) { if (error.code!=="ENOENT") throw error; }
  }
  return {rssKiB,ticks,processes,at:performance.now()};
}
async function page(count) {
  const send = data => fetch(location.pathname,{method:"POST",body:JSON.stringify(data)});
  const video = document.querySelector("video");
  try {
    if (video) {
    let frames=0, presented=0, total=0, dropped=0;
    const frame=(_,meta)=>{
      frames++;
      presented=meta.presentedFrames;
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback?.(frame);
    await video.play();
    await send({phase:"playing", width:video.videoWidth, height:video.videoHeight});
    const times=[];
    const input = document.querySelector("input");
    input.addEventListener("input",()=>{
      const start=performance.now();
      requestAnimationFrame(()=>times.push(performance.now()-start));
    });
    const timer=setInterval(()=>{
      const playback=video.getVideoPlaybackQuality();
      total=Math.max(total,playback.totalVideoFrames,video.webkitDecodedFrameCount||0);
      dropped=Math.max(dropped,playback.droppedVideoFrames,video.webkitDroppedFrameCount||0);
      input.value+="a";input.dispatchEvent(new Event("input"));},100);
    await new Promise(resolve=>video.onended=resolve);
    clearInterval(timer);
    times.sort((a,b)=>a-b);
    const quality=video.getVideoPlaybackQuality();
    await send({phase:"ended",total:Math.max(total,quality.totalVideoFrames),frames,presented,
      dropped:total?Math.max(dropped,quality.droppedVideoFrames):null,
      syntheticP95:times[Math.ceil(times.length*.95)-1],samples:times.length});
    }
    const attempts=[];
    for (let i=0;i<count;i++) {
      await checkRTC(row=>attempts.push(row));

    }
    await send({phase:"rtc",attempts});
  } catch(error) {await send({phase:"error",name:error.name});}
}
const rtcSource=await readFile(new URL("./webkit-rtc.js",import.meta.url),"utf8");
const movie=await readFile(new URL("./probe.webm",import.meta.url));
const results=[];
for(let run=1;run<=3;run++){
  assert.ok(!(await surfaces()).some(row=>row.appId===appId),"Existing Browser");
  const windowInstanceId="rtc-"+crypto.randomUUID(), route="/"+crypto.randomUUID();
  const result={variant,run};
  let first, start, complete;
  const finished=new Promise(resolve=>complete=resolve);
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const path=new URL(req.url).pathname;
    if(path===route+"/video") return new Response(movie,{headers:{"Content-Type":"video/webm","Content-Length":String(movie.length)}});
    if(path!==route)return new Response(null,{status:404});
    if(req.method==="POST"){
      const row=await req.json();
      result[row.phase]=row;
      if(row.phase==="playing"){result.startupMs=Math.round(performance.now()-start);first=await sample();}
      if(row.phase==="ended"){
        const last=await sample();
        result.rssKiB=last.rssKiB;result.processes=last.processes;
        result.cpuPct=100000*(last.ticks-first.ticks)/(hz*(last.at-first.at));
      }
      if(["rtc","error"].includes(row.phase))complete();
      return new Response("ok");
    }
    return new Response('<!doctype html>'+(variant==='channel'?'':'<input><video muted playsinline src="'+route+'/video"></video>')+'<script>'+rtcSource+'('+page.toString()+')('+(variant==='stock'?1:run===3?6:7)+')</script>',{headers:{"Content-Type":"text/html"}});
  }});
  try{
    start=performance.now();
    await rpc("DesktopAppRegistryRpc.launchApp",{id:appId,startupIntent:"new",windowInstanceId,incognito:true,url:"http://127.0.0.1:"+server.port+route});
    let timer;
    try {
      await Promise.race([finished,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("Fixture timeout "+JSON.stringify(result))),110000);
      })]);
    } finally { clearTimeout(timer); }
    assert.ok((await surfaces()).some(row=>row.windowInstanceId===windowInstanceId&&row.appId===appId));
    results.push(result);
    process.stdout.write(JSON.stringify(result)+"\n");
    if (variant==="channel") continue;
    assert.equal(result.playing?.width,1920);
    assert.equal(result.playing?.height,1080);
    assert.ok(result.ended?.total>0||result.ended?.presented>0);
  }finally{
    server.stop(true);
    await closeOwnedAppFixture({appId,windowInstanceId,listWindows,surfaces,rpc});
  }
}

if(variant!=="stock"){
  const attempts=results.flatMap(row=>row.rtc?.attempts||[]);
  assert.equal(attempts.length,20,"Missing successful data-channel trials");
  for (const trial of attempts) {
    assert.equal(trial.result,true);
    assert.ok(trial.candidates.every(value=>value>0));
    assert.ok(trial.ice.every(state=>["connected","completed"].includes(state)));
    assert.deepEqual(trial.closed,["closed","closed"]);
  }
}
