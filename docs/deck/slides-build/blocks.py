import html.parser, re
VOID={'br','img','meta','link','input','hr','col','source','path','rect','line','circle','polygon','polyline','ellipse','use','stop'}
def blocks(src):
    """Return {section_id: [(tag, cls, html)]} of top-level children of each <section>."""
    out={}
    class P(html.parser.HTMLParser):
        def __init__(s):
            super().__init__(convert_charrefs=False); s.depth=0; s.sec=None; s.cur=None; s.start=None; s.lines=[0]
        def off(s):
            l,c=s.getpos(); return s.lines[l-1]+c
        def handle_starttag(s,t,a):
            if t in VOID: 
                if s.sec is not None and s.depth==1 and t!='br': pass
                return
            a=dict(a)
            if t=='section' and s.depth==0:
                s.sec=a.get('id') or 'overview'; out[s.sec]=[]; s.depth=1; return
            if s.sec is None: return
            if s.depth==1:
                s.cur=(t,a.get('class','')); s.start=s.off()
            s.depth+=1
        def handle_startendtag(s,t,a): pass
        def handle_endtag(s,t):
            if t in VOID or s.sec is None: return
            s.depth-=1
            if s.depth==0: s.sec=None; return
            if s.depth==1 and s.cur:
                end=src.index('>', s.off())+1
                out[s.sec].append((s.cur[0],s.cur[1],src[s.start:end])); s.cur=None
    p=P()
    acc=0
    for ln in src.split('\n'):
        p.lines.append(acc+len(ln)+1); acc+=len(ln)+1
    p.lines=[0]+p.lines[:-1] if False else p.lines
    p.feed(src)
    return out
