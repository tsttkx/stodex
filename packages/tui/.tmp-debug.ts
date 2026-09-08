const {adaptMessageBundles}=await import('./src-claude/stodex/message-adapter.ts')
const {buildMessageLookups, normalizeMessages}=await import('./src-claude/utils/messages.ts')
const m={info:{id:'m',role:'assistant',time:{created:1},modelID:'x'},parts:[{type:'tool',id:'p',callID:'call',tool:'bash',state:{status:'completed',input:{command:'pwd'},output:'done',time:{end:2}}}]}
const a=adaptMessageBundles([m], [{hookID:'pre',hookName:'PreToolUse:Bash',hookEvent:'PreToolUse',toolUseID:'call',resolved:false},{hookID:'post',hookName:'PostToolUse:Bash',hookEvent:'PostToolUse',toolUseID:'call',resolved:true}])
console.log(a.messages.map(x=>({type:x.type,parent:x.parentToolUseID,tool:x.toolUseID,data:x.data,att:x.attachment})))
const n=normalizeMessages(a.messages)
const l=buildMessageLookups(n,a.messages)
console.log([...l.inProgressHookCounts.entries()], [...l.resolvedHookCounts.entries()], [...l.progressMessagesByToolUseID.entries()].map(([k,v])=>[k,v.length]))
