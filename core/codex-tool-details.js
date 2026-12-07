'use strict';
const {preview}=require('./acp-tool-preview');
const cached=new WeakMap();
const sourceOutput=tool=>tool.output ?? (tool.input?.changes ? {changes:tool.input.changes} : null);

// Keep full native items at the writer. Collapsed cards need labels and a small
// preview, not megabytes of the same output inside both input and output.
function compactCodexTools(cards,{hubSessionId,threadId}={}) {
  return cards.map(card=>!card.toolCalls?.length ? card : {...card,toolCalls:card.toolCalls.map(tool=>{
    if(tool.resultRef?.source==='codex-app-server')return {...tool,resultRef:{...tool.resultRef,hubSessionId}};
    const item=tool.input && typeof tool.input==='object' ? tool.input : null;
    let compact=item && cached.get(item);
    if(!compact || compact.originalOutput!==tool.output) {
      const input={};
      // 计划模式的计划正文在 plan 条目的 text 上（item/plan/delta 累积），不留就成了空计划。
      for(const key of ['id','type','command','cwd','path','file_path','pattern','query','url','title',...(item?.type==='plan'?['text']:[])]) {
        if(typeof item?.[key]==='string')input[key]=item[key].slice(0,key==='command'?8192:1024);
      }
      if(Array.isArray(item?.changes))input.changes=item.changes.map(change=>({path:change.path,kind:change.kind}));
      if(Array.isArray(item?.locations))input.locations=item.locations.map(location=>({path:location.path,line:location.line}));
      const output=sourceOutput(tool);
      const running = ['running','inProgress'].includes(item?.status);
      // 查看图片 / 生成图片的结果：快照只带图片元数据（路径或「需按需读取」），base64 不进文字预览（差距清单 #7）。
      const tools=require('./tool-images');
      const images=tools.collectToolImages(output,/^image(View|Generation)$/.test(item?.type || '') ? item : null);
      const shown=images.some(image=>image.data)?tools.withoutImageData(output):output;
      const text = running && item?.type === 'commandExecution' && typeof output === 'string'
        ? output.slice(-2048) : output==null ? '' : typeof shown==='string' && images.some(image=>image.data) ? '[图片]' : preview(shown).text;
      compact={input,output:text,originalOutput:tool.output,hasOutput:output!=null,
        ...(images.length?{images:tools.toolImageMeta(images)}:{})};
      if(item)cached.set(item,compact);
    }
    return {...tool,input:compact.input,output:compact.output,resultTruncated:compact.hasOutput,...(compact.images?{images:compact.images}:{}),
      resultRef:{source:'codex-app-server',hubSessionId,threadId,turnId:card.providerTurnId,itemId:tool.id}};
  })});
}
function toolResult(cards,reference,threadId) {
  if(reference.threadId!==threadId)throw Error('工具详情不属于当前 Codex 会话');
  const tool=cards.find(card=>card.providerTurnId===reference.turnId)?.toolCalls?.find(tool=>tool.id===reference.itemId);
  if(!tool || tool.resultRef)throw Error('未找到完整 Codex 工具来源，请重新载入会话');
  const value=sourceOutput(tool);
  return typeof value==='string'?value:JSON.stringify(value??'',null,2);
}
module.exports={compactCodexTools,toolResult};
