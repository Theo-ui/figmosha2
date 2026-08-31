// Exercise the pure helpers from plugin/code.js against a stubbed Figma.
//
// The parts worth pinning down are the ones with no Figma in them: the hex
// conversion, and the order h.frame() applies auto-layout properties in —
// getting that order wrong makes Figma silently ignore the settings.
//
//     node tests/helpers.test.js
const fs = require("fs");
const path = require("path").join(__dirname, "..", "plugin", "code.js");
const src = fs.readFileSync(path, "utf8");

const order = [];   // records the sequence of property writes on a frame

function makeFrame() {
  const f = {
    _children: [],
    width: 100, height: 100,
    appendChild(c) { order.push("appendChild"); this._children.push(c); },
    resize(w, h) { order.push("resize"); this.width = w; this.height = h; },
  };
  return new Proxy(f, {
    set(t, k, v) {
      if (typeof v !== "function") order.push(String(k));
      t[k] = v;
      return true;
    },
  });
}

const figma = {
  showUI() {},
  ui: { onmessage: null, postMessage() {} },
  createFrame: makeFrame,
  currentPage: { selection: [] },
  variables: {},
  // postIdentity() runs at load time and reads both of these.
  root: { name: "Stub File", children: [] },
  setCurrentPageAsync: async () => {},
};

// code.js is written for the plugin sandbox: evaluate it with our stub in scope
// and hand back the HELPERS object it builds.
const h = new Function("figma", "__html__", src + "\nreturn HELPERS;")(figma, "");

let failed = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${ok ? "" : `\n         got ${a}\n         want ${e}`}`);
}

// hex — the /255 conversion that gets hand-rolled wrong
check("hex #ffffff", h.hex("#ffffff"), { r: 1, g: 1, b: 1 });
check("hex 000000 without #", h.hex("000000"), { r: 0, g: 0, b: 0 });
check("hex shorthand #f00", h.hex("#f00"), { r: 1, g: 0, b: 0 });
check("hex #808080", h.hex("#808080"), { r: 128 / 255, g: 128 / 255, b: 128 / 255 });

let threw = false;
try { h.hex("#12"); } catch (e) { threw = /expected #RGB/.test(e.message); }
check("hex rejects garbage", threw, true);

// solid
check("solid paint", h.solid("#ff0000"),
      [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }]);
check("solid with opacity", h.solid("#ff0000", 0.5),
      [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 0.5 }]);

// frame — the whole point is the order Figma demands
order.length = 0;
const parent = makeFrame();
const f = h.frame(parent, {
  name: "Card", layout: "V", spacing: 16, padding: [24, 12], radius: 8,
  fill: "#ffffff", align: { primary: "CENTER", counter: "MIN" },
});
const idx = (k) => order.indexOf(k);
check("appendChild before layoutMode", idx("appendChild") < idx("layoutMode"), true);
check("layoutMode before sizing", idx("layoutMode") < idx("primaryAxisSizingMode"), true);
check("sizing before itemSpacing", idx("primaryAxisSizingMode") < idx("itemSpacing"), true);
check("hugs both axes when unsized", [f.primaryAxisSizingMode, f.counterAxisSizingMode],
      ["AUTO", "AUTO"]);
check("padding [v,h] expands", [f.paddingTop, f.paddingRight, f.paddingBottom, f.paddingLeft],
      [24, 12, 24, 12]);
check("layout shorthand V", f.layoutMode, "VERTICAL");
check("fill from hex", f.fills, [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]);
check("align applied", [f.primaryAxisAlignItems, f.counterAxisAlignItems], ["CENTER", "MIN"]);

// a pinned width must not be overwritten by hug
order.length = 0;
const fixed = h.frame(parent, { layout: "H", w: 320 });
check("pinned width stays FIXED", fixed.primaryAxisSizingMode, undefined);
check("pinned width still hugs height", fixed.counterAxisSizingMode, "AUTO");
check("resize after layoutMode", order.indexOf("layoutMode") < order.indexOf("resize"), true);

// numeric padding
const p = h.frame(parent, { layout: "V", padding: 20 });
check("numeric padding", [p.paddingTop, p.paddingRight], [20, 20]);

// sel
figma.currentPage.selection = [
  { id: "1:2", name: "Btn", type: "FRAME", width: 100, height: 40 },
];
check("sel maps selection", h.sel(), [
  { id: "1:2", name: "Btn", type: "FRAME", w: 100, h: 40 },
]);

// batch — suspends auto-layout around a bulk edit, restores layoutMode after.
// Writing to a child of an auto-layout frame reflows the whole sibling list, so
// a full-set edit is O(n^2); measured 63.8x on 800 children.
(async () => {
  const al = makeFrame();
  al.layoutMode = "VERTICAL";
  let seenInside = null;
  const ret = await h.batch(al, async () => { seenInside = al.layoutMode; return "done"; });
  check("batch suspends layout inside", seenInside, "NONE");
  check("batch restores layoutMode", al.layoutMode, "VERTICAL");
  check("batch passes the return value through", ret, "done");

  // A throw must not leave the frame with its layout switched off.
  const al2 = makeFrame();
  al2.layoutMode = "HORIZONTAL";
  let caught = null;
  try { await h.batch(al2, async () => { throw new Error("boom"); }); }
  catch (e) { caught = e.message; }
  check("batch rethrows", caught, "boom");
  check("batch restores layoutMode after a throw", al2.layoutMode, "HORIZONTAL");

  // Nothing to suspend on a plain frame — must not invent a layoutMode.
  const plain = makeFrame();
  const r2 = await h.batch(plain, async () => "ran");
  check("batch is a no-op without auto-layout", [r2, plain.layoutMode], ["ran", undefined]);

  const nested = makeFrame();
  nested.layoutMode = "NONE";
  await h.batch(nested, async () => {});
  check("batch leaves layoutMode NONE alone", nested.layoutMode, "NONE");

  // gotoPage — dynamic-page forbids `figma.currentPage = page`
  figma.root.children = [{ id: "0:1", name: "Cover" }, { id: "0:2", name: "Components" }];
  let went = null;
  figma.setCurrentPageAsync = async (pg) => { went = pg.name; };
  await h.gotoPage("Components");
  check("gotoPage by name", went, "Components");
  await h.gotoPage("0:1");
  check("gotoPage by id", went, "Cover");
  let missed = false;
  try { await h.gotoPage("Nope"); } catch (e) { missed = /no page named/.test(e.message); }
  check("gotoPage names the pages it has", missed, true);

  console.log(failed ? `\n${failed} FAILED` : "\nall helper checks passed");
  process.exit(failed ? 1 : 0);
})();
