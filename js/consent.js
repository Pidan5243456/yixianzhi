const Consent=window.Consent={
 async state(){if(AppAPI.demo)return {ai_processing:!!Store.get().aiConsent,analytics:!!Store.get().privacyOk};const r=await AppAPI.request('/api/consents'),data=await r.json();if(!r.ok)throw Error(data.error||'授权状态无法读取');return data;},
 async set(purpose,granted){if(AppAPI.demo){Store.set(purpose==='ai_processing'?{aiConsent:granted}:{privacyOk:granted});await LocalState.flush();return;}
  const r=await AppAPI.request('/api/consents',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({purpose,granted})}),data=await r.json();if(!r.ok)throw Error(data.error||'授权更新失败');if(purpose==='analytics'){Store.set({privacyOk:granted});await LocalState.flush();}
 },
 async ensure(){if(AppAPI.demo&&!(window.AIConfig&&AIConfig.configured()))return;const key=LocalState.key,epoch=LocalState.epoch,state=await this.state();if(key!==LocalState.key||epoch!==LocalState.epoch)throw Error('账号已切换');if(state.ai_processing)return;
  const msg=AppAPI.demo?'所选照片和衣物资料会直接发往你在设置中配置的云端 AI 服务处理，可能消耗你的云端额度。是否同意？':'所选照片和衣物资料会发到你连接的衣先知服务，由它配置的本地模型或第三方 AI 处理，可能消耗可用额度。是否同意？';
  if(!confirm(msg))throw Object.assign(Error('已取消'),{handled:true});await this.set('ai_processing',true);
 }
};
