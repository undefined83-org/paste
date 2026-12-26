/** Headers apply even when the serving URL is opened at top level. */
export const PAGE_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

// Runs before agent scripts. Messages are hints, never an authority or an identity.
const REPORT = `<script>(()=>{
const send=m=>parent.postMessage({pastePage:1,...m},'*');
const d=document.documentElement;let last=0,observing=false,done=false;
function size(){
  const h=Math.ceil(d.getBoundingClientRect().height)+(innerHeight-d.clientHeight);
  if(h!==last){last=h;send({t:'size',h,wide:d.scrollWidth>d.clientWidth+1});}
}
function ready(){
  const b=document.body,c=b?.cloneNode(true);
  c?.querySelectorAll('script,style,template').forEach(n=>n.remove());
  const empty=!c||(!c.textContent.trim()&&!c.querySelector('img,svg,canvas,video,input,button'));
  send({t:'ready',empty});
  size();
  if(window.ResizeObserver&&!observing){observing=true;const r=new ResizeObserver(size);r.observe(d);if(b)r.observe(b);}
}
addEventListener('load',()=>setTimeout(()=>{done=true;ready()},0));
addEventListener('pagehide',()=>send({t:'left'}));
addEventListener('message',e=>{
  if(e.source!==parent)return;
  if(e.data?.pasteTheme)d.style.colorScheme=e.data.pasteTheme;
  if(e.data?.pasteProbe===1&&done){last=0;ready();}
});
})()</script>`;

export function pageDocument(source: string): string {
  // A meta policy also protects unsaved srcdoc previews. Header-only directives are omitted.
  const meta = PAGE_CSP.replace('sandbox allow-scripts; ', '').replace("; frame-ancestors 'self'", '');
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${meta}">${REPORT}` + source;
}
