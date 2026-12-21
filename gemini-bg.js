(() => {
  const ext=typeof browser!=='undefined'?browser:chrome;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const normGemUrl = raw => {
    try {
      const u = new URL(raw);
      return u.origin + u.pathname.replace(/^\/u\/\d+/, '').replace(/\/$/, '');
    } catch (_) { return String(raw || ''); }
  };
  ext.runtime.onConnect.addListener(port=>{
    if(port.name!=='sauda-gemini-batch' || !port.sender?.tab ||
       !port.sender.url?.startsWith('https://gemini.google.com/')) return;
    let stopped=false, visibleId=null, fallback=false, chain=Promise.resolve();
    const owned=new Set(), source=port.sender.tab;
    async function release(id){
      if(owned.delete(id)) await ext.tabs.remove(id).catch(()=>{});
    }
    port.onDisconnect.addListener(()=>{
      stopped=true;
      for(const id of owned) release(id);
    });
    async function poll(id,job,timeout) {
      let end=Date.now()+timeout,notified=false;
      let reason='connection';
      while(!stopped && Date.now()<end) {
        let result;
        try {
          result=await Promise.race([
            ext.tabs.sendMessage(id,{type:'SAUDA_GEMINI_READ',url:job.url,helper:id===visibleId,withThinking:!!job.withThinking},{frameId:0}),
            sleep(2200).then(()=>null)
          ]);
        } catch (_) {}
        if(result?.messages?.length && normGemUrl(result.url)===normGemUrl(job.url)) return result;
        if(result?.error) return result;
        if(result?.wait==='verification'){
          if(id!==visibleId)return {error:'verification'};
          if(!notified){
            notified=true;end=Date.now()+90000;
            send({progress:'verification',key:job.key});
          }
        }
        if(result?.wait) reason=result.wait;
        await sleep(340);
      }
      return {error:reason};
    }
    function send(data){if(!stopped) port.postMessage(data);}
    async function visible(job) {
      if(stopped) return;
      send({progress:'retry',key:job.key});
      if(visibleId!=null){
        try {
          await ext.tabs.update(visibleId,{url:job.url});
        } catch (_) {owned.delete(visibleId);visibleId=null;}
      }
      if(visibleId==null){
        const win=await ext.windows.create({type:'popup',width:860,height:690,url:job.url});
        visibleId=win?.tabs?.[0]?.id ?? (win?.id!=null ? (await ext.tabs.query({windowId:win.id}))?.[0]?.id : null);
        if(visibleId==null){send({error:'window',key:job.key});return;}
        owned.add(visibleId);
        if(stopped){await release(visibleId);return;}
      }
      const result=await poll(visibleId,job,22000);
      send({...result,key:job.key});
    }
    async function read(job){
      const u=new URL(job.url);
      if(u.origin!=='https://gemini.google.com' || u.username || u.password ||
        !/^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+|notebook\/[\w-]+)\/[\w-]+\/?$/.test(u.pathname)) throw Error('URL');
      if(!fallback) {
        const opts={url:job.url,active:false};
        if(source?.windowId!=null) opts.windowId=source.windowId;
        const tab=await ext.tabs.create(opts);
        owned.add(tab.id);
        let result;
        try { result=await poll(tab.id,job,10500); } finally { await release(tab.id); }
        if(stopped)return;
        if(result.messages){ send({...result,key:job.key});return; }
        if(['empty','connection','route','verification'].includes(result.error)) fallback=true;
      }
      chain=chain.then(()=>visible(job)).catch(()=>send({error:'window',key:job.key}));
      await chain;
    }
    port.onMessage.addListener(job=>read(job).catch(()=>send({error:'tab',key:job.key})));
  });
})();
