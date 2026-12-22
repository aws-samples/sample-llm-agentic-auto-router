"""Build a paged presentation from the long-form deck. Usage: python3 -I build.py <src.html> <out.html>"""
import re, sys
import os; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from blocks import blocks

src_path, out_path = sys.argv[1], sys.argv[2]
src = open(src_path, encoding='utf-8').read()
B = blocks(src)
css_src = src[src.index('<style>') + 7:src.index('</style>')]


def b(sec, *idx):
    return ''.join(B[sec][i][2] for i in idx)


def sec_title(sec):
    h = B[sec][0][2]
    num = re.search(r'<span class="n">(\d+)</span>', h)
    text = re.sub(r'<span class="n">\d+</span>', '', h)
    text = re.sub(r'<[^>]+>', '', text).strip()
    return (num.group(1) if num else ''), text


def rows(table_html, keep):
    """Header row plus the body rows whose 0-based body index is in keep."""
    trs = re.findall(r'<tr>.*?</tr>', table_html, re.S)
    head, body = trs[0], trs[1:]
    return '<table>' + head + ''.join(body[i] for i in keep) + '</table>'


def table(sec, i):
    return B[sec][i][2]


def fig(sec, i, h=None):
    html = B[sec][i][2]
    if h:
        html = html.replace('<figure class="', f'<figure style="--fh:{h}px" class="', 1)
    return html


def cols(left, right, ratio='1fr 1fr'):
    return f'<div class="cols" style="grid-template-columns:{ratio}"><div>{left}</div><div>{right}</div></div>'


S = []  # (section id or None, subtitle, body html, extra class)


def slide(sec, sub, body, cls=''):
    S.append((sec, sub, body, cls))


# ---------------------------------------------------------------- slides
slide('overview', '', b('overview', 1) + fig('overview', 2, 430) + b('overview', 4))
slide(None, 'agenda', '')  # filled below

slide('why', '前缀缓存', b('why', 1) + fig('why', 2, 390) + b('why', 3, 4))
slide('why', '逐请求换模型的代价', b('why', 5) + fig('why', 6, 420) + b('why', 7, 8))

slide('cache', '三方分工', b('cache', 1) + fig('cache', 2, 470) + b('cache', 3))
slide('cache', '谁做什么', table('cache', 4))
slide('cache', '这本账怎么记', b('cache', 6) + fig('cache', 7, 330) + b('cache', 8, 9))
slide('cache', '账本的用途，以及怎么不弄坏缓存', b('cache', 11) + b('cache', 13) + b('cache', 14))

slide('idea', '三档模型', b('idea', 1, 2) + table('idea', 5))
slide('idea', '只在断点切换', fig('idea', 3, 560) + b('idea', 4))

slide('lineage', '对话线', b('lineage', 1, 2) + fig('lineage', 3, 420) + b('lineage', 4))
slide('lineage', '怎么认出同一个会话', b('lineage', 6) + table('lineage', 7) + b('lineage', 8))
slide('lineage', '六种免费断点', table('lineage', 10) + b('lineage', 11))
slide('lineage', '真实会话里的样子', fig('lineage', 13, 600) + b('lineage', 14))

slide('decide', '决策流程', fig('decide', 1, 680) + b('decide', 2))
slide('decide', '期望档位从哪来', fig('decide', 4, 150) + b('decide', 5) + b('decide', 6) + table('decide', 7))

slide('gate', '回本点', b('gate', 1) + fig('gate', 2, 450) + b('gate', 3, 5))
slide('gate', '降档条件与 Codex', b('gate', 4) + b('gate', 6, 7))

slide('assessor', '流程', fig('assessor', 1, 230) + b('assessor', 2) + b('assessor', 4))
_card, _out = re.findall(r'<div>\n(.*?)\n</div>', B['assessor'][3][2], re.S)
def _flat(h):
    """Slides only: put each innermost {...} of the highlighted JSON on one line."""
    return re.sub(r'\{\n((?:[ ]+(?:[^{}\n ][^{}\n]*)?\n)+?)[ ]*\}', lambda m: '{ ' + ', '.join(x.strip().rstrip(',') for x in m.group(1).splitlines()) + ' }', h)
_card, _out = _flat(_card), _flat(_out)
slide('assessor', 'task card 示例', _card)
slide('assessor', '判断结果', _out)
slide('assessor', '输出校验', b('assessor', 6, 19))
slide('assessor', '由代码映射 tier', b('assessor', 8, 9, 10))
slide('assessor', '示例：fast 与 standard', b('assessor', 12) + rows(table('assessor', 13), range(0, 5)))
slide('assessor', '示例：deep 与 frontier', rows(table('assessor', 13), range(5, 8)) + b('assessor', 14))
slide('assessor', '示例：改一个值会怎样', b('assessor', 16, 17))
slide('assessor', '映射参数与交给 core', b('assessor', 18))

slide('evidence', '基准测试', fig('evidence', 1, 560) + b('evidence', 2))
slide('evidence', '实验发现与对应设计', table('evidence', 3) + b('evidence', 4))

slide('arch', '部署架构', fig('arch', 1, 700))
slide('arch', '每一跳的鉴权与隔离', table('arch', 2))
slide('arch', 'Router 对调用方的检查顺序', table('arch', 5) + b('arch', 6))

slide('providers', '三类 provider', b('providers', 1) + fig('providers', 2, 480) + b('providers', 3))
slide('providers', '三类对照', table('providers', 4))
slide('providers', '接入规则', b('providers', 6, 7))
slide('providers', '出口边界与控制台管理', b('providers', 9) + table('providers', 10) + b('providers', 11))
slide('providers', '接入自部署模型（vLLM / SGLang）', b('providers', 13, 14))
slide('providers', '自部署模型：网络与服务端参数', b('providers', 15) + table('providers', 16) + b('providers', 17))
slide('providers', '接入三方 SaaS', b('providers', 19, 20))

slide('lanes', '档位旁边的路线', b('lanes', 1) + fig('lanes', 2, 520) + b('lanes', 3))
slide('lanes', 'lane 不是档位', b('lanes', 4, 5))
slide('lanes', 'sealed 与非 sealed', b('lanes', 7) + table('lanes', 8))
slide('lanes', '合规只靠绑定', b('lanes', 10, 11, 12))
slide('lanes', '绑定的前提', b('lanes', 14, 15))
slide('lanes', '拒绝码', table('lanes', 17) + b('lanes', 18))
slide('lanes', '例子：HR 系统只用提供方 X', b('lanes', 20, 21, 22))

slide('fail', '故障处理', fig('fail', 1, 470) + b('fail', 2))
slide('fail', '容量与开销', b('fail', 3, 4))

slide('console', '路由决策', fig('console', 1, 640) + b('console', 2))
slide('console', '路由策略', fig('console', 3, 640) + b('console', 4))
slide('console', '节省', fig('console', 5, 640) + b('console', 6))
slide('console', '响应头与 lane', b('console', 7, 8))

slide('onboard', '客户端配置与部署', b('onboard', 1))
slide('onboard', '上线节奏', b('onboard', 3, 4))

slide('gw', '上下两层', fig('gw', 1, 500) + b('gw', 3))
slide('gw', '能力对照', table('gw', 2))

slide('litellm', '切换时机', b('litellm', 1) + fig('litellm', 2, 470) + b('litellm', 3))
slide('litellm', '对照（一）', rows(table('litellm', 4), [0, 1, 2, 3]))
slide('litellm', '对照（二）', rows(table('litellm', 4), [4, 5, 6, 7, 8, 9]))
slide('litellm', '怎么看这个区别', b('litellm', 5, 6))

slide('limits', '', table('limits', 1))
slide(None, 'end', '')

# ---------------------------------------------------------------- render
first_of = {}
for i, (sec, *_rest) in enumerate(S):
    if sec and sec not in first_of:
        first_of[sec] = i + 1

order = ['why', 'cache', 'idea', 'lineage', 'decide', 'gate', 'assessor', 'evidence', 'arch', 'providers',
         'lanes', 'fail', 'console', 'onboard', 'gw', 'litellm', 'limits']
groups = [('问题与思路', order[0:4]), ('决策机制', order[4:8]), ('部署、提供方与 lane', order[8:14]),
          ('对比与边界', order[14:17])]
agenda = '<div class="agenda">'
for g, secs in groups:
    agenda += f'<div class="ag"><h3>{g}</h3><ol>'
    for s in secs:
        n, t = sec_title(s)
        agenda += f'<li><a href="#{first_of[s]}"><span class="an">{n}</span>{t}</a></li>'
    agenda += '</ol></div>'
agenda += '</div>'

header_p = re.search(r'<header>.*?<p>(.*?)</p></header>', src, re.S).group(1)
footer_note = re.search(r'<footer>(.*?)</footer>', src, re.S).group(1)

out = []
total = len(S)
for i, (sec, sub, body, cls) in enumerate(S, 1):
    if sec is None and sub == 'agenda':
        out.append(f'<section class="slide" data-i="{i}"><div class="hd"><h2>目录</h2></div>'
                   f'<div class="bd"><div class="in">{agenda}</div></div></section>')
        continue
    if sec is None and sub == 'end':
        out.append(f'<section class="slide cover end" data-i="{i}"><div class="cv">'
                   f'<h1>Auto Router 技术图解</h1><p class="lead">面向编码 agent 的缓存感知模型路由</p>'
                   f'<p class="note">{footer_note}</p><p class="note">完整图文版：LLM_Auto_Router_技术图解0.6.html</p></div></section>')
        continue
    n, t = sec_title(sec)
    pill = f'<span class="n">{n}</span>' if n else ''
    subt = f'<span class="sub">{sub}</span>' if sub else ''
    out.append(f'<section class="slide {cls}" data-i="{i}"><div class="hd">{pill}<h2>{t}</h2>{subt}</div>'
               f'<div class="bd"><div class="in">{body}</div></div></section>')

cover = (f'<section class="slide cover" data-i="0"><div class="cv"><div class="kicker">技术图解</div>'
         f'<h1>Auto Router</h1><p class="lead">面向编码 agent 的缓存感知模型路由</p>'
         f'<p class="note">{header_p}</p><p class="hint">← → 翻页 · F 全屏 · 输入页码 + Enter 跳转</p></div></section>')
out.insert(0, cover)
# renumber: cover is slide 1
html_slides = []
for k, s in enumerate(out, 1):
    html_slides.append(re.sub(r'data-i="\d+"', f'data-i="{k}"', s, count=1))
# agenda links were computed without the cover; shift by one
joined = '\n'.join(html_slides)
joined = re.sub(r'<a href="#(\d+)"><span class="an">', lambda m: f'<a href="#{int(m.group(1)) + 1}"><span class="an">', joined)

SLIDE_CSS = r'''
html,body{margin:0;height:100%;background:#0b1520;overflow:hidden}
body{font-size:25px;line-height:1.6}
#stage{position:absolute;left:50%;top:50%;width:1600px;height:900px;transform-origin:0 0}
.slide{position:absolute;inset:0;background:#fff;border:0;margin:0;border-radius:0;display:flex;flex-direction:column;padding:40px 64px 50px;
  opacity:0;visibility:hidden;overflow:hidden}
.anim .slide{transition:opacity .22s ease}
.slide.on{opacity:1;visibility:visible}
.slide .hd{display:flex;align-items:center;gap:14px;border-bottom:2px solid var(--line);padding-bottom:14px;margin-bottom:20px;flex:none}
.slide .hd h2{margin:0;font-size:34px;line-height:1.25}
.slide .hd .n{display:inline-block;min-width:46px;height:46px;line-height:46px;text-align:center;border-radius:10px;background:var(--blue);color:#fff;font-size:22px;font-weight:700;padding:0 8px}
.slide .hd .sub{margin-left:auto;color:var(--muted);font-size:22px;font-weight:600}
.slide .bd{flex:1;min-height:0;position:relative}
.slide .in{transform-origin:0 0}
.slide p{margin:10px 0}
.slide h3{font-size:27px;margin:18px 0 8px}
.slide table{font-size:23px;margin:10px 0}
.slide th,.slide td{padding:10px 14px}
.slide code{font-size:.86em}
.slide pre{font-size:19.5px;line-height:1.55;padding:18px 22px}
.slide .cap{font-size:18.5px;margin:6px 2px 10px}
.slide .key{font-size:23px;padding:14px 22px}
.slide .stat{padding:18px 20px}.slide .stat b{font-size:40px}.slide .stat b[style]{font-size:26px!important}.slide .stat span{font-size:20px}
.slide .tier{padding:18px 22px}.slide .tier h4{font-size:27px}.slide .tier p{font-size:21px}
.slide .step{padding:16px 18px}.slide .step p{font-size:19.5px;line-height:1.5}.slide .step b{font-size:22px}
.slide ul,.slide ol{padding-left:28px}.slide li{margin:6px 0}
.slide .fig{margin:10px 0 4px;padding:12px;overflow:visible}
.slide .fig svg{min-width:0;width:100%;max-height:var(--fh,520px)}
.slide .fig.shot img{width:auto;max-width:100%;max-height:var(--fh,600px);margin:0 auto}
.slide .grid2>div>h3:first-child{margin-top:4px}
.cols{display:grid;gap:28px}
.cover{background:#10243a;color:#fff;justify-content:center;padding:80px 110px}
.cover .kicker{font-size:24px;letter-spacing:.2em;color:#8fb3d9;font-weight:700}
.cover h1{font-size:84px;margin:10px 0 6px;line-height:1.15}
.cover .lead{font-size:38px;color:#dfe8f3;margin:0 0 40px}
.cover .note{font-size:20px;color:#a9bccf;max-width:1250px}
.cover .hint{position:absolute;bottom:48px;font-size:17px;color:#7f97ae}
.cover.end h1{font-size:60px}
.agenda{display:grid;grid-template-columns:repeat(4,1fr);gap:22px;margin-top:10px}
.ag{border:1px solid var(--line);border-radius:14px;padding:18px 20px;background:#fafcfe}
.ag h3{margin:0 0 10px;font-size:26px;color:var(--blue)}
.ag ol{list-style:none;padding:0;margin:0}.ag li{margin:12px 0}
.ag a{color:var(--ink);text-decoration:none;font-size:23px;line-height:1.4;display:flex;gap:10px}
.ag a:hover{color:var(--blue)}
.ag .an{flex:none;display:inline-block;min-width:34px;height:34px;line-height:34px;text-align:center;border-radius:7px;background:var(--blue);color:#fff;font-size:15px;font-weight:700}
#bar{position:fixed;left:0;top:0;height:4px;background:#3b8cf0;transition:width .2s;z-index:5}
#pg{display:none;position:fixed;right:18px;bottom:12px;color:#8fa6bf;font:14px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;z-index:5;user-select:none}
#jump{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#10243a;color:#fff;border-radius:8px;padding:8px 16px;font-size:18px;display:none;z-index:6}
.ft{position:absolute;left:64px;right:64px;bottom:14px;display:flex;justify-content:space-between;font-size:16px;color:#9aa7b4}
.cover .ft{display:none}
@media print{
  @page{size:1600px 900px;margin:0}
  html,body{overflow:visible;background:#fff;height:auto}
  #stage{position:static;transform:none!important;width:1600px;height:auto}
  .slide{position:relative;opacity:1;visibility:visible;width:1600px;height:900px;page-break-after:always;break-after:page;transition:none}
  #bar,#pg,#jump{display:none}
}
'''

JS = r'''
(function(){
const stage=document.getElementById('stage');
const slides=[...document.querySelectorAll('.slide')];
const N=slides.length, bar=document.getElementById('bar'), pg=document.getElementById('pg'), jump=document.getElementById('jump');
let cur=0, typed='';
slides.forEach((s,k)=>{ if(!s.classList.contains('cover')){ const f=document.createElement('div'); f.className='ft';
  f.innerHTML='<span>Auto Router 技术图解</span><span class="pn">'+(k+1)+' / '+N+'</span>'; s.appendChild(f);} });
function scaleStage(){ const s=Math.min(innerWidth/1600, innerHeight/900);
  stage.style.transform='translate('+(-800*s)+'px,'+(-450*s)+'px) scale('+s+')'; }
function fit(s){ const bd=s.querySelector('.bd'); if(!bd) return 1; const inn=bd.firstElementChild;
  inn.style.transform=''; inn.style.width=''; const avail=bd.clientHeight; let h=inn.scrollHeight;
  if(h<=avail+1){ s.dataset.scale='1'; return 1; }
  let k=avail/h;
  for(let it=0; it<6; it++){ inn.style.width=(100/k)+'%'; h=inn.scrollHeight; const nk=Math.min(1,avail/h); if(Math.abs(nk-k)<0.004){k=nk;break;} k=nk; }
  inn.style.width=(100/k)+'%'; h=inn.scrollHeight; k=Math.min(k, avail/h);
  inn.style.transform='scale('+k+')'; s.dataset.scale=k.toFixed(3); return k; }
function show(i){ i=Math.max(0,Math.min(N-1,i)); slides[cur].classList.remove('on'); cur=i; slides[cur].classList.add('on');
  bar.style.width=((cur+1)/N*100)+'%'; pg.textContent=(cur+1)+' / '+N;
  if(location.hash!=='#'+(cur+1)) history.replaceState(null,'','#'+(cur+1)); }
function fromHash(){ const n=parseInt(location.hash.slice(1),10); return isNaN(n)?0:n-1; }
function fitAll(){ slides.forEach(fit); const r=document.getElementById('fitreport'); if(r) r.textContent=slides.map((s,k)=>(k+1)+':'+(s.dataset.scale||'1')).join(' '); }
addEventListener('resize', scaleStage);
addEventListener('hashchange', ()=>show(fromHash()));
addEventListener('keydown', e=>{
  if(e.metaKey||e.ctrlKey||e.altKey) return;
  const k=e.key;
  if(/^[0-9]$/.test(k)){ typed+=k; jump.textContent='跳到 '+typed; jump.style.display='block'; return; }
  if(k==='Enter' && typed){ show(parseInt(typed,10)-1); typed=''; jump.style.display='none'; e.preventDefault(); return; }
  if(k==='Escape'){ typed=''; jump.style.display='none'; return; }
  if(['ArrowRight','ArrowDown','PageDown',' ','Enter','n','j'].includes(k)){ e.preventDefault(); show(cur+1); }
  else if(['ArrowLeft','ArrowUp','PageUp','Backspace','p','k'].includes(k)){ e.preventDefault(); show(cur-1); }
  else if(k==='Home'){ show(0); } else if(k==='End'){ show(N-1); }
  else if(k==='f'||k==='F'){ if(document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); }
});
document.addEventListener('click', e=>{
  if(e.target.closest('a,button,summary,details,pre,code,input')) return;
  if(window.getSelection && String(window.getSelection())) return;
  if(e.clientX < innerWidth*0.25) show(cur-1); else show(cur+1);
});
let tx=null; addEventListener('touchstart',e=>{tx=e.touches[0].clientX},{passive:true});
addEventListener('touchend',e=>{ if(tx===null) return; const dx=e.changedTouches[0].clientX-tx; if(Math.abs(dx)>50) show(cur+(dx<0?1:-1)); tx=null; });
scaleStage(); slides[0].classList.add('on');
const go=()=>{ fitAll(); show(fromHash()); setTimeout(()=>document.body.classList.add('anim'),50); };
if(document.readyState==='complete') go(); else addEventListener('load', go);
if(document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);
})();
'''

page = f'''<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Auto Router 技术图解 · 演示版</title>
<style>{css_src}
{SLIDE_CSS}</style></head><body>
<div id="bar"></div><div id="stage">
{joined}
</div><div id="pg"></div><div id="jump"></div><div id="fitreport" hidden></div>
<script>{JS}</script>
</body></html>'''
open(out_path, 'w', encoding='utf-8').write(page)
print('slides', len(html_slides))
