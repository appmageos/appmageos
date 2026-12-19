async function checkRTC(send, limitMs=10000) {
  if (typeof RTCPeerConnection!=="function") return send({phase:"rtc",result:"unavailable",failurePhase:"gather"});
  const start=performance.now(), elapsed=()=>Math.round(performance.now()-start);
  const peers=[], candidates=[0,0], snapshots=[];
  let connectedMs=null, echoMs=null, timer, slow;
  const connected=()=>peers.length===2 && peers.every(p=>["connected","completed"].includes(p.iceConnectionState));
  const phase=()=>candidates.includes(0)?"gather":connected()?"channel":"connect";
  async function capture() {
    const row={ms:elapsed(),phase:phase(),ice:peers.map(p=>p.iceConnectionState)};
    snapshots.push(row);
    row.stats=await Promise.all(peers.map(async peer=>{
      try {
        const stats=await peer.getStats();
        function describe(id) {
          const c=stats.get(id), ip=c?.address||c?.ip||"";
          return {type:c?.candidateType??null,protocol:c?.protocol??null,
            family:!ip?null:/^fe[89ab]/i.test(ip)?"link-local-v6":ip.includes(":")?"v6":/^\d+\./.test(ip)?"v4":"hostname"};
        }
        return [...stats.values()].filter(s=>s.type==="candidate-pair").map(s=>({
          state:s.state??null,nominated:s.nominated??null,requestsSent:s.requestsSent??null,
          responsesReceived:s.responsesReceived??null,local:describe(s.localCandidateId),remote:describe(s.remoteCandidateId)
        }));
      } catch(error) {return {error:error.name};}
    }));
  }
  let reason, slowStats;
  try {
    for(let i=0;i<2;i++) peers.push(new RTCPeerConnection({iceServers:[]}));
    const [a,b]=peers, pending=[];
    let resolve,reject;
    const done=new Promise((ok,fail)=>{resolve=ok;reject=fail;});
    timer=setTimeout(()=>reject(new Error("timeout")),limitMs);
    if(limitMs>10000) slow=setTimeout(()=>{slowStats=capture();},10000);
    function progress() {
      if(connected()) connectedMs??=elapsed();
      if(connectedMs!==null && echoMs!==null) resolve();
    }
    for(const [i,left] of peers.entries()){
      left.oniceconnectionstatechange=progress;
      left.onicecandidate=event=>{
        if(event.candidate?.candidate) {candidates[i]++;pending.push([peers[1-i],event.candidate]);}
      };
    }
    const dc=a.createDataChannel("probe");
    b.ondatachannel=e=>{e.channel.onmessage=m=>e.channel.send(m.data);};
    dc.onopen=()=>dc.send("probe");
    dc.onmessage=e=>{if(e.data==="probe"){echoMs=elapsed();progress();}};
    async function negotiate(){
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
      while(a.signalingState!=="closed" && echoMs===null) {
        while(pending.length) {const [peer,c]=pending.shift();await peer.addIceCandidate(c);}
        await new Promise(ok=>setTimeout(ok,100));
      }
    }
    negotiate().catch(reject);
    await done;
    dc.close();
  } catch(error) {
    reason=error.message==="timeout"?"timeout":error.name;
    await Promise.race([capture(),new Promise(ok=>setTimeout(ok,1000))]);
  } finally {
    clearTimeout(timer);clearTimeout(slow);
    if(slowStats) await Promise.race([slowStats,new Promise(ok=>setTimeout(ok,1000))]);
    const ice=peers.map(p=>p.iceConnectionState), gathering=peers.map(p=>p.iceGatheringState);
    const failure=reason?{failurePhase:phase(),reason}:{};
    peers.forEach(p=>p.close());
    await send({phase:"rtc",result:!reason,...failure,connectedMs,echoMs,ice,gathering,candidates,
      snapshots,closed:peers.map(p=>p.signalingState)},peers.map(p=>new WeakRef(p)));
  }
}
