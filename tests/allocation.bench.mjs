import { mkdtemp, cp, symlink, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
const dest = "项目经验集/验证/36-连续创作";
const dir = await mkdtemp(join(tmpdir(), "allocation-"));
try {
  for (const path of ["src", "apps", "tests", "package.json"])
    await cp(path, join(dir, path), { recursive: true });
  await symlink(resolve("node_modules"), join(dir, "node_modules"), "dir");
  const stats = [];
  for (const group of ["当前", "分配后互借"]) {
    if (group === "分配后互借") {
      const path = join(dir, "src/features/memory/context.ts");
      const prev = await readFile(path, "utf8");
      const change = prev.replace(
        /import \{ allocate, contextBudget \}/,
        'import { balanced as allocate } from "../../domain/balancedBudget.ts";\nimport { contextBudget }',
      );
      if (prev === change) throw Error("未找到预算入口");
      await writeFile(path, change);
    }
    for (const test of ["stage4-baseline.test", "stage5-settings.bench"]) {
      const start = performance.now();
      execFileSync(process.execPath, ["--test", "tests/" + test + ".ts"], {
        cwd: dir,
        env: { ...process.env, WRITE_HYBRID: "1" },
        stdio: "inherit",
      });
      const time = Math.round(performance.now() - start);
      const name = test.startsWith("stage4") ? "hybrid-C" : "settings-evaluation";
      const data = JSON.parse(await readFile(join(dir, "tests/fixtures/" + name + ".json"), "utf8"));
      stats.push({
        group,
        test,
        ms: time,
        rows: (data.byGroup ?? data.summary).filter(
          (r) => r.group === "合计" && (!r.retrieval || r.retrieval === "hybrid"),
        ),
      });
    }
  }
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, "allocation.json"), JSON.stringify(stats, null, 2) + "\n");
} finally {
  await rm(dir, { recursive: true, force: true });
}
