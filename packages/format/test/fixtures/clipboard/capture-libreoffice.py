"""Makes the libreoffice-*.html and .txt captures: builds a sample text document and a sample sheet in
LibreOffice, selects everything and saves what it would put on the clipboard.

    python3 capture-libreoffice.py <output folder>      (needs LibreOffice and its python3-uno)
"""

import subprocess, sys, tempfile, time
import uno
from com.sun.star.beans import PropertyValue
from com.sun.star.text.ControlCharacter import PARAGRAPH_BREAK as PB, LINE_BREAK as LB
from com.sun.star.awt.FontWeight import BOLD, NORMAL
from com.sun.star.awt.FontSlant import ITALIC, NONE as UPRIGHT
from com.sun.star.table.CellHoriJustify import CENTER

OUT = sys.argv[1]
PROFILE = tempfile.mkdtemp()


def pv(n, v):
    p = PropertyValue()
    p.Name = n
    p.Value = v
    return p


def save(ctl, name):
    tr = ctl.getTransferable()
    for f in tr.getTransferDataFlavors():
        m = f.MimeType
        if m == "text/html" or m.startswith("text/plain"):
            d = tr.getTransferData(f)
            b = d.value if hasattr(d, "value") else d
            if isinstance(b, str):
                b = b.encode()
            open(f"{OUT}/{name}.{'html' if m=='text/html' else 'txt'}", "wb").write(b)


proc = subprocess.Popen(
    [
        "soffice",
        "--headless",
        "--norestore",
        "--nologo",
        "--accept=socket,host=127.0.0.1,port=2002;urp;",
        f"-env:UserInstallation=file://{PROFILE}",
    ],
    stderr=subprocess.DEVNULL,
)
try:
    l = uno.getComponentContext()
    r = l.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", l)
    for _ in range(60):
        try:
            c = r.resolve("uno:socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext")
            break
        except Exception:
            time.sleep(0.5)
    d = c.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", c)
    doc = d.loadComponentFromURL("private:factory/swriter", "_blank", 0, (pv("Hidden", True),))
    t = doc.Text
    cur = t.createTextCursor()

    def run(s, **k):
        t.insertString(cur, s, False)
        r = t.createTextCursorByRange(cur.Start)
        r.goLeft(len(s), True)
        for p in ("CharWeight", "CharPosture", "CharUnderline", "CharStrikeout", "HyperLinkURL", "CharBackColor"):
            r.setPropertyToDefault(p)
        for p, v in k.items():
            r.setPropertyValue(p, v)
        cur.gotoEnd(False)

    def para(style, runs, level=None, numbering=None):
        cur.ParaStyleName = style
        cur.NumberingStyleName = numbering or ""
        if numbering:
            cur.NumberingLevel = level
        for s, k in runs:
            run(s, **k) if s != "\n" else t.insertControlCharacter(cur, LB, False)
        t.insertControlCharacter(cur, PB, False)

    P = "Text body"
    para("Heading 1", [("Quarterly plan", {})])
    para(
        P,
        [
            ("We shipped the ", {}),
            ("editor", dict(CharWeight=BOLD)),
            (", the ", {}),
            ("sync server", dict(CharPosture=ITALIC)),
            (", ", {}),
            ("three", dict(CharUnderline=1)),
            (" ", {}),
            ("old", dict(CharStrikeout=1)),
            (" ", {}),
            ("highlighted", dict(CharBackColor=0xFFFF00)),
            (" things. See the ", {}),
            ("roadmap", dict(HyperLinkURL="https://example.com/roadmap?a=1&b=2")),
            (".", {}),
        ],
    )
    para(P, [("First line", {}), ("\n", {}), ("second line of the same paragraph", {})])
    para("Heading 2", [("Lists", {})])
    B = "List 1"
    N = "Numbering 123"
    for s, l in (("Fruit", 0), ("Apple", 1), ("Pear", 1), ("Bread", 0)):
        para(P, [(s, {})], l, B)
    para(P, [("Between the lists", {})])
    for s, l in (("Draft", 0), ("Write", 1), ("Check", 1), ("Send", 0)):
        para(P, [(s, {})], l, N)
    para("Quotations", [("A quoted paragraph.", {})])
    para("Preformatted Text", [("const a = 1;", {})])
    para("Preformatted Text", [("  return a;", {})])
    para("Heading 2", [("A table", {})])
    cur.ParaStyleName = P
    cur.NumberingStyleName = ""
    tb = doc.createInstance("com.sun.star.text.TextTable")
    tb.initialize(4, 3)
    t.insertTextContent(cur, tb, False)
    for a, v in dict(
        A1="Name",
        B1="Role",
        C1="Notes",
        A2="Ann",
        B2="Editor",
        C2="",
        A3="Total",
        C3="2",
        A4="Bo",
        B4="Writer",
        C4="Part-time",
    ).items():
        ce = tb.getCellByName(a)
        cc = ce.createTextCursor()
        cc.ParaStyleName = "Table Heading" if a.endswith("1") else "Table Contents"
        ce.insertString(cc, v, False)
    k = tb.createCursorByCellName("A3")
    k.gotoCellByName("B3", True)
    k.mergeRange()
    cur.gotoEnd(False)
    para(P, [("After the table.", {})])
    ctl = doc.CurrentController
    v = ctl.ViewCursor
    v.gotoStart(False)
    v.gotoEnd(True)
    v.gotoEnd(True)
    save(ctl, "libreoffice-writer")
    doc.close(True)
    doc = d.loadComponentFromURL("private:factory/scalc", "_blank", 0, (pv("Hidden", True),))
    sh = doc.Sheets.getByIndex(0)
    C = sh.getCellRangeByName
    for a, v in dict(
        A1="Team", A2="Name", B2="Hours", C2="Notes", A3="Ann", A4="Bo", C4="Part-time", A5="Total"
    ).items():
        C(a).String = v
    C("A1:C1").merge(True)
    C("A1").HoriJustify = CENTER
    C("A1:C2").CharWeight = BOLD
    C("B3").Value = 12.5
    C("B4").Value = 8
    C("B5").Formula = "=SUM(B3:B4)"
    C("C3").String = "Mondays\nTuesdays"
    C("A3").CharPosture = ITALIC
    C("B5").CharWeight = BOLD
    doc.CurrentController.select(C("A1:C5"))
    save(doc.CurrentController, "libreoffice-calc")
    doc.close(True)
    try:
        d.terminate()
    except Exception:
        pass
finally:
    time.sleep(1)
    proc.terminate()
