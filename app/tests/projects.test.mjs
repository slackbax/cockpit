import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

/** One of the panels' modules on stand-ins for everything it imports: only its pure functions are called. */
async function load(name, stubs = {}) {
  const context = createContext({ console });
  const source = await readFile(new URL(`../mods/cockpit/${name}`, import.meta.url), "utf8");
  const mod = new SourceTextModule(source, { context, identifier: name });
  const stub = (spec) => {
    const values = stubs[spec] ?? {};
    const names = [...new Set([...Object.keys(values), ...[...source.matchAll(new RegExp(`import \\{([^}]*)\\} from "${spec.replace(/[./]/g, "\\$&")}"`, "g"))].flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean))])];
    const star = new RegExp(`import \\* as \\w+ from "${spec.replace(/[./]/g, "\\$&")}"`).test(source);
    return new SyntheticModule(star ? [...names, "default"] : names, function () {
      for (const n of names) this.setExport(n, values[n] ?? (() => null));
      if (star) this.setExport("default", values);
    }, { context, identifier: spec });
  };
  await mod.link(async (spec) => {
    const m = stub(spec);
    await m.link(() => {});
    return m;
  });
  await mod.evaluate();
  return mod.namespace;
}

test("Files marks each changed file and counts the changes under every folder up to its repository", async () => {
  const files = await load("files.js");
  const { files: marks, under } = files.marksOf([{ root: "/w/api", files: [{ path: "lib/quota.ex", status: "M" }, { path: "lib/plans/free.ex", status: "A" }] }]);
  assert.equal(marks.get("/w/api/lib/quota.ex"), "M");
  assert.equal(under.get("/w/api/lib"), 2);
  assert.equal(under.get("/w/api/lib/plans"), 1);
  assert.equal(under.get("/w/api"), 2, "the repository's own row counts them all");
  assert.equal(under.get("/w"), undefined, "nothing above the repository");
});

test("Files opens the way from the root down to each repository the agent works in, and one outside it on its own", async () => {
  const files = await load("files.js");
  const repos = [{ path: "/w/apps/api" }, { path: "/elsewhere/web" }];
  assert.deepEqual([...files.pathsTo("/w", repos)], ["/w/apps", "/w/apps/api", "/elsewhere/web"]);
  assert.deepEqual(files.outside("/w", repos).map((r) => r.path), ["/elsewhere/web"], "listed above the folder's tree");
});

test("Changes numbers a diff's lines from its hunks, removed lines on the old side", async () => {
  const changes = await load("changes.js");
  const rows = changes.diffRows(["@@ -10,2 +10,3 @@", " keep", "-old", "+new", "+more"]);
  assert.deepEqual(rows.map((r) => [r.kind, r.number ?? null]), [["@", null], [" ", 10], ["-", 11], ["+", 11], ["+", 12]]);
});

test("a status entry reads as one letter: conflicts, deletions, additions and new files, else a change", async () => {
  const projects = await load("projects.js");
  assert.deepEqual(["UU", " D", "??", "A ", " M", "AA"].map(projects.statusLetter), ["U", "D", "A", "A", "M", "U"]);
});

test("Windows panels normalize hub paths and use the installed shell for folder listing", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }),
    shared: () => ({ cwd: "C:\\acme", repos: [{ path: "C:\\acme\\api", name: "api" }] }),
  } });
  assert.equal(projects.where().cwd, "C:/acme");
  assert.equal(projects.where().repos[0].path, "C:/acme/api");
  const calls = [];
  const files = await load("files.js", {
    herdr: { exec: async (...args) => { calls.push(args); return { code: 0, stdout: "d\0api\0f\0notes.txt\0" }; } },
    "./hub.js": { tool: async (name) => { assert.equal(name, "sh"); return "C:/Program Files/Git/usr/bin/sh.exe"; } },
    "./projects.js": { where: () => ({ cwd: "C:/acme", repos: [] }), whereKey: () => "acme", reposOf: async () => [] },
  });
  let pending;
  const cx = { spawn: (run) => { pending = run(cx); }, notify() {}, timer: { every() {} } };
  const tree = new files.default();
  tree.init({}, cx);
  await pending;
  assert.equal(calls[0][0], "C:/Program Files/Git/usr/bin/sh.exe");
  assert.equal(calls[0][1].at(-1), "C:/acme");
  assert.deepEqual(Array.from(tree.entries.get("C:/acme"), (e) => [e.name, e.dir]), [["api", true], ["notes.txt", false]]);
});

test("Windows path sources normalize drive, UNC, mixed and spaced paths while Unix spelling stays intact", async () => {
  for (const platform of ["windows", "linux", "macos"]) {
    for (const [path, windows] of [
      ["C:\\", "C:/"], ["c:/", "c:/"], ["\\\\server\\share\\acme\\", "//server/share/acme/"],
      ["C:\\acme/api\\", "C:/acme/api/"], ["C:\\acme work\\api", "C:/acme work/api"], ["/acme/back\\slash", "/acme/back/slash"],
    ]) {
      const projects = await load("projects.js", { herdr: {
        window: () => ({ platform }), shared: () => ({ cwd: path, repos: [{ path, name: "api" }] }),
      } });
      const expected = platform === "windows" ? windows : path;
      assert.equal(projects.where().cwd, expected);
      assert.equal(projects.where().repos[0].path, expected);
    }
  }
});

test("Windows pane, focus, space and git fallback paths share separators and trim CRLF", async () => {
  for (const source of ["pane", "focus", "space"]) {
    const path = "c:\\acme work\\api";
    const projects = await load("projects.js", { herdr: {
      window: () => ({ platform: "windows" }), shared: () => null,
      spaces: () => [{ active: true, folder: path }],
      focused: () => source === "pane" ? { pane: "p1" } : source === "focus" ? { cwd: path } : null,
      panes: () => [{ pane: "p1", cwd: path }],
      exec: async (program, args, options) => {
        assert.equal(program, "git");
        assert.equal(options.cwd, "c:/acme work/api");
        return { code: 0, stdout: "c:\\acme work\\api\r\n" };
      },
    } });
    assert.equal(projects.where().cwd, "c:/acme work/api");
    const repos = await projects.reposOf(projects.where());
    assert.equal(repos[0].path, "c:/acme work/api");
    assert.equal(repos[0].name, "api");
  }
});

test("Files awaits shell lookup, preserves path arguments and fails closed without Git tools", async () => {
  for (const missing of [false, true]) {
    for (const path of ["C:/", "c:/acme work/api/", "//server/share/acme", "C:/acme/api"]) {
      const calls = [];
      const hub = await load("hub.js", {
        net: { default: {} },
        herdr: {
          window: () => ({ platform: "windows" }), appHome: () => "C:/acme/herdr",
          readTextFile: async () => JSON.stringify(missing ? {} : { unixbin: "C:/Program Files/Git/usr/bin" }),
        },
      });
      const files = await load("files.js", {
        herdr: { exec: async (...args) => { calls.push(args); return { code: 0, stdout: "f\0notes.txt\0d\0api\0" }; } },
        "./hub.js": { tool: hub.tool },
        "./projects.js": { where: () => ({ cwd: path, repos: [] }), whereKey: () => path, reposOf: async () => [] },
      });
      let pending;
      const cx = { spawn: (run) => { pending = run(cx); }, notify() {}, timer: { every() {} } };
      const tree = new files.default();
      tree.init({}, cx);
      await pending;
      assert.equal(calls.length, missing ? 0 : 1);
      if (!missing) {
        assert.equal(calls[0][0], "C:/Program Files/Git/usr/bin/sh.exe");
        assert.equal(calls[0][1].at(-1), path);
        assert.deepEqual(Array.from(tree.entries.get(path), (e) => [e.name, e.dir]), [["api", true], ["notes.txt", false]]);
      }
    }
  }
  const unix = await load("hub.js", { net: { default: {} }, herdr: { window: () => ({ platform: "linux" }) } });
  assert.equal(await unix.tool("sh"), "sh");
});

test("Windows Files treats repositories below a drive root as descendants", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "C:\\", repos: [{ path: "C:\\acme\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.deepEqual(Array.from(files.pathsTo(w.cwd, w.repos)), ["C:/acme", "C:/acme/api"]);
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
});

test("Windows Files compares drive letters and directory names without case sensitivity", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "c:\\acme", repos: [{ path: "C:\\ACME\\apps\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
  assert.equal(files.pathsTo(w.cwd, w.repos).size, 2);
});

test("Windows Files treats a trailing folder separator as the same root", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "C:\\acme\\", repos: [{ path: "C:\\acme\\apps\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
  assert.equal(files.pathsTo(w.cwd, w.repos).size, 2);
});


test("Windows Files opens listed folders across case differences and keeps their display spelling", async () => {
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const tree = new files.default();
  tree.root = "c:/Acme/";
  tree.repos = [{ path: "C:/ACME/Apps/API/" }, { path: "C:/Acme-other/web" }];
  tree.open = new Set(Array.from(files.pathsTo(tree.root, tree.repos), (path) => path.toLowerCase()));
  tree.entries = new Map([
    ["c:/acme", [{ name: "apps", dir: true }]],
    ["c:/acme/apps", [{ name: "Api", dir: true }]],
    ["c:/acme/apps/api", [{ name: "Quota.ex", dir: false }]],
  ]);
  assert.deepEqual(Array.from(tree.rows(), (row) => row.path), ["C:/Acme-other/web", "c:/Acme/apps", "c:/Acme/apps/Api", "c:/Acme/apps/Api/Quota.ex"]);
  const marks = files.marksOf([{ root: "C:/ACME/Apps/API", files: [{ path: "quota.ex", status: "M" }] }]);
  assert.equal(marks.files.get("c:/acme/apps/api/quota.ex"), "M");
  assert.equal(marks.under.get("c:/acme/apps/api"), 1);
  tree.toggle("c:/Acme/apps", { notify() {} });
  assert.equal(tree.open.has("c:/acme/apps/api"), false);
});

test("Files preserves Unix path case and Windows UNC ancestry boundaries", async () => {
  const unix = await load("files.js", { herdr: { window: () => ({ platform: "linux" }) } });
  assert.equal(unix.outside("/acme", [{ path: "/ACME/api" }]).length, 1);
  assert.deepEqual(Array.from(unix.pathsTo("/acme", [{ path: "/ACME/api" }])), ["/ACME/api"]);
  const windows = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const tree = new windows.default();
  tree.root = "C:/";
  tree.repos = [{ path: "C:/Acme/API" }];
  tree.open = new Set(Array.from(windows.pathsTo(tree.root, tree.repos), (p) => p.toLowerCase()));
  tree.entries = new Map([["c:/", [{ name: "Acme", dir: true }]], ["c:/acme", [{ name: "API", dir: true }]]]);
  assert.deepEqual(Array.from(tree.rows(), (r) => r.path), ["C:/Acme", "C:/Acme/API"]);
  assert.equal(windows.marksOf([{ root: "C:/", files: [{ path: "Quota.ex", status: "M" }] }]).under.get("c:/"), 1);
  tree.root = null;
  tree.repos = [];
  assert.deepEqual(Array.from(tree.rows()), []);
  const repos = [{ path: "//SERVER/Share/Acme/API/" }, { path: "//server/share-other/api" }];
  assert.deepEqual(Array.from(windows.pathsTo("//server/share/", repos)), ["//server/share/Acme", "//server/share/Acme/API", "//server/share-other/api"]);
  assert.deepEqual(Array.from(windows.outside("//server/share/", repos), (r) => r.path), ["//server/share-other/api"]);
});
