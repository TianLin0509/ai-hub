'use strict';
const fs=require('node:fs');
// 与 renderer/terminal-input-controller.js 的预览白名单一致：缩略图看得见的，发出去也要带上（P1-8）。
const IMAGE_END=/\.(?:png|jpe?g|webp|gif|bmp)(?![A-Za-z0-9])/gi;
const IMAGE_WHOLE=/\.(?:png|jpe?g|webp|gif|bmp)$/i;
const DRIVE_START=/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g;
const BAD_CHARS=/["<>|*?\t]/;
// ACP 只收 png / jpeg / webp / gif（core/acp-session.js 发送前按扩展名或 data URL 认）。
const ACP_LOCAL=/\.(?:png|jpe?g|webp|gif)$/i;

// ── BMP → PNG（P1-8 复审 P1-1）──────────────────────────────────────
// Electron nativeImage 读不了 BMP（2026-12-04 Electron 41 实测 isEmpty），这里直接解未压缩的 24 / 32 位 BMP
// （画图、截图工具存的都是这种），编码成 PNG data URL；调色板、RLE 等少见格式返回 null，由 validateImages 明确报错。
let CRC_TABLE=null;
function crc32(buf) {
  if(!CRC_TABLE){CRC_TABLE=new Int32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;CRC_TABLE[n]=c;}}
  let c=-1;for(let i=0;i<buf.length;i++)c=CRC_TABLE[(c^buf[i])&0xff]^(c>>>8);
  return (c^-1)>>>0;
}
function pngChunk(type,data) {
  const len=Buffer.alloc(4);len.writeUInt32BE(data.length);
  const body=Buffer.concat([Buffer.from(type,'ascii'),data]);
  const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len,body,crc]);
}
function bmpToPng(buf) {
  try {
    if(!buf || buf.length<54 || buf.toString('ascii',0,2)!=='BM')return null;
    const offset=buf.readUInt32LE(10),dib=buf.readUInt32LE(14),width=buf.readInt32LE(18),rawHeight=buf.readInt32LE(22);
    const planes=buf.readUInt16LE(26),bpp=buf.readUInt16LE(28),compression=buf.readUInt32LE(30);
    const height=Math.abs(rawHeight),topDown=rawHeight<0;
    const headerEnd=14+dib+(bpp===32 && compression===3 && dib<52 ? 12 : 0);
    if(dib<40 || planes!==1 || offset<headerEnd || width<=0 || !height || width*height>50e6)return null;
    let masks=null;
    if(bpp===24 && compression===0) masks=null;
    else if(bpp===32 && compression===0) masks=[0xff0000,0xff00,0xff,0];
    else if(bpp===32 && compression===3) {
      const at=dib>=52?14+40:14+dib;
      masks=[buf.readUInt32LE(at),buf.readUInt32LE(at+4),buf.readUInt32LE(at+8),dib>=56?buf.readUInt32LE(at+12):0];
    } else return null;
    const rowSize=Math.floor((bpp*width+31)/32)*4;
    if(offset+rowSize*height>buf.length)return null;
    const channel=(value,mask)=>{if(!mask)return null;let shift=0;while(!((mask>>>shift)&1))shift++;const max=mask>>>shift;return Math.round(((value&mask)>>>shift)*255/max);};
    const out=Buffer.alloc((width*4+1)*height);
    let anyAlpha=false;
    for(let y=0;y<height;y++){
      const src=offset+(topDown?y:height-1-y)*rowSize,dst=y*(width*4+1);
      out[dst]=0;
      for(let x=0;x<width;x++){
        const o=dst+1+x*4;
        if(bpp===24){const p=src+x*3;out[o]=buf[p+2];out[o+1]=buf[p+1];out[o+2]=buf[p];out[o+3]=255;}
        else{const v=buf.readUInt32LE(src+x*4);out[o]=channel(v,masks[0]);out[o+1]=channel(v,masks[1]);out[o+2]=channel(v,masks[2]);
          const a=channel(v,masks[3]);out[o+3]=a===null?255:a;if(a)anyAlpha=true;}
      }
    }
    // 32 位 BMP 常见 alpha 全 0（含义是「不用 alpha」），照原样会变全透明：一律当不透明。
    if(bpp===32 && masks[3] && !anyAlpha)for(let y=0;y<height;y++)for(let x=0;x<width;x++)out[y*(width*4+1)+1+x*4+3]=255;
    const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6;
    return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),pngChunk('IHDR',ihdr),
      pngChunk('IDAT',require('node:zlib').deflateSync(out)),pngChunk('IEND',Buffer.alloc(0))]);
  } catch { return null; }
}
const MAX_BMP_READ_BYTES=32*1024*1024;
function defaultConvertBmp(file) {
  // 转换前先看文件体积，防止超大 BMP（如几 GB 假文件）把主线程同步整读撑爆（复审 P1）。
  const size=fs.statSync(file).size;
  if(size>MAX_BMP_READ_BYTES)return null;
  const png=bmpToPng(fs.readFileSync(file));
  return png ? 'data:image/png;base64,'+png.toString('base64') : null;
}
// 统一出口：ACP 能直接收的格式原样 localImage；.bmp 转成 PNG data URL（带 path 供卡片显示）；转不了的保留 localImage，
// 由 validateImages 报「暂不支持」。渲染层显式传的附件与主进程兜底识别都过这一步（复审 P1-1）。
function normalizeAttachment(item,{convertBmp=defaultConvertBmp}={}) {
  if(!item || item.type!=='localImage' || !/\.bmp$/i.test(item.path || ''))return item;
  let url=null;
  try{url=convertBmp(item.path);}catch{url=null;}
  return url ? {type:'image',url,path:item.path} : item;
}
function normalizeAttachments(list,options) { return (Array.isArray(list)?list:[]).map(item=>normalizeAttachment(item,options)); }

// ── 从用户正文识别图片路径 ───────────────────────────────────────────
// 卡片引用（renderer/card-quote.js：「> 引用自【…】：」加连续的 > 行）是别人说过的话，里面的路径不当附件（复审 P1-3）。
function stripCardQuotes(body) {
  const out=[];let inQuote=false;
  for(const line of String(body).split(/\r?\n/)){
    if(/^> 引用自【/.test(line)){inQuote=true;continue;}
    if(inQuote && /^>/.test(line))continue;
    inQuote=false;out.push(line);
  }
  return out;
}
function pathsInLine(line,exists) {
  const found=[];
  // 引号整段只当一条路径检查，查完把这段挖掉，免得里面的「a.png copy.jpg」再被拆出 a.png（复审 P1-2）；
  // 记录出现位置，最后按原文顺序排回，裸路径与引号路径混写时不反序（复审 P2）。
  let rest=line.replace(/"([^"\r\n]+)"|'([^'\r\n]+)'/g,(whole,dq,sq,matchOffset)=>{
    const inner=(dq ?? sq).trim();
    if(!/^[A-Za-z]:[\\/]/.test(inner))return whole;
    if(IMAGE_WHOLE.test(inner) && !BAD_CHARS.test(inner) && inner.indexOf(':',2)===-1 && exists(inner))found.push([matchOffset,inner]);
    return ' '.repeat(whole.length);
  });
  // 不加引号的（粘贴 / 拖入，可能含空格）：每个盘符起点取「最长且真实存在」的那条，命中即停，再从它结尾往后找。
  const ends=[...rest.matchAll(IMAGE_END)].map(m=>m.index+m[0].length);
  let consumed=0;
  for(const m of rest.matchAll(DRIVE_START)){
    const start=m.index;
    if(start<consumed)continue;
    for(const end of ends.filter(e=>e>start).reverse()){
      const file=rest.slice(start,end);
      if(BAD_CHARS.test(file) || file.indexOf(':',2)!==-1)continue;
      if(exists(file)){found.push([start,file]);consumed=end;break;}
    }
  }
  return found.sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
}
function imagePaths(text,options={}) {
  // 只看用户正文：Hub 规则、梦境索引、`!命令` 结果这些附带块里碰巧提到的图片路径不当附件（P1-8）。
  const body=require('./synthetic-user-filter').splitHubEnvelopes(text).text;
  const exists=options.exists || (file=>fs.existsSync(file));
  const found=[];
  for(const line of stripCardQuotes(body ?? ''))found.push(...pathsInLine(line,exists));
  return normalizeAttachments([...new Set(found)].map(file=>({type:'localImage',path:file})),options);
}
function validateImages(files,model,capabilities) {
  if(!files.length)return;
  if(!capabilities?.promptCapabilities?.image || /^(deepseek-v4|deepseek-flash|glm-5\.2|qwen3\.7-max)/.test(model || ''))
    throw new Error('当前模型或 Harness 不支持图片，请移除图片或切换支持图片的模型');
  const unsupported=files.find(file=>file.type==='localImage' && !ACP_LOCAL.test(file.path || ''));
  if(unsupported)throw new Error(/\.bmp$/i.test(unsupported.path || '')
    ? '暂不支持这种 .bmp 图片（调色板或压缩格式），请另存为 PNG / JPG 后再发' : '不支持的图片类型：'+unsupported.path);
  const maximum=capabilities?._meta?.imageCapability?.maxImagesPerTurn || 4;
  if(files.length>maximum)throw new Error('当前 Harness 一次最多接收 '+maximum+' 张图片');
  const bytes=files.reduce((n,file)=>n+(file.type==='localImage'?fs.statSync(file.path).size:Buffer.byteLength(file.url || '')*0.75),0);
  if(bytes>10*1024*1024)throw new Error('图片合计超过 10 MB，请压缩后发送');
}
module.exports={imagePaths,validateImages,normalizeAttachment,normalizeAttachments,bmpToPng};
