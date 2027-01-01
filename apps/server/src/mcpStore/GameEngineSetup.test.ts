// oxlint-disable effecttsgo/node-builtin-import -- builds small game projects on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { UNITY_MCP_VERSION } from "@t3tools/contracts/mcpStore";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { type EngineHost, listEngineProjects, setupEngineProject } from "./GameEngineSetup.ts";

let root = "";
let host: EngineHost;
const closed = () => Promise.resolve(false);

const write = async (path: string, content: string | Buffer) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, content);
};
const read = (path: string) => NodeFSP.readFile(path, "utf8");

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t5-engine-"));
  host = {
    platform: "win32",
    home: root,
    env: { APPDATA: NodePath.join(root, "roaming"), LOCALAPPDATA: NodePath.join(root, "local") },
  };
});
afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

describe("Unity", () => {
  const manifestOf = (project: string) => NodePath.join(project, "Packages", "manifest.json");
  const createProject = async (manifest: unknown) => {
    const project = NodePath.join(root, "My Game");
    await write(manifestOf(project), JSON.stringify(manifest, null, 2));
    await write(
      NodePath.join(project, "ProjectSettings", "ProjectVersion.txt"),
      "m_EditorVersion: 6000.4.4f1\n",
    );
    return project;
  };

  it("lists Unity Hub's projects and sets one up", async () => {
    const project = await createProject({
      dependencies: { "com.unity.ugui": "2.0.0" },
      scopedRegistries: [
        { name: "Mine", url: "https://package.openupm.com/", scopes: ["com.mine"] },
      ],
    });
    await write(
      NodePath.join(root, "roaming", "UnityHub", "projects-v1.json"),
      JSON.stringify({
        data: { [project]: { lastModified: 1 }, [NodePath.join(root, "gone")]: {} },
      }),
    );
    const listed = { path: project, name: "My Game", version: "6000.4.4f1" };
    expect((await listEngineProjects("unity", host)).projects).toEqual([
      { ...listed, ready: false },
    ]);

    expect(await setupEngineProject("unity", project, host)).toEqual({ ok: true });
    const first = await read(manifestOf(project));
    expect(JSON.parse(first)).toEqual({
      dependencies: {
        "com.unity.ugui": "2.0.0",
        "com.coplaydev.unity-mcp": UNITY_MCP_VERSION,
      },
      scopedRegistries: [
        {
          name: "Mine",
          url: "https://package.openupm.com/",
          scopes: ["com.mine", "com.coplaydev.unity-mcp"],
        },
      ],
    });
    expect((await listEngineProjects("unity", host)).projects).toEqual([
      { ...listed, ready: true },
    ]);

    await setupEngineProject("unity", project, host);
    expect(await read(manifestOf(project))).toBe(first);
  });

  it("keeps a newer package and replaces an older one", async () => {
    for (const [before, after] of [
      ["11.0.0", "11.0.0"],
      ["file:../mcp", "file:../mcp"],
      ["9.7.3", UNITY_MCP_VERSION],
    ]) {
      const project = await createProject({ dependencies: { "com.coplaydev.unity-mcp": before } });
      await setupEngineProject("unity", project, host);
      expect(JSON.parse(await read(manifestOf(project))).dependencies).toEqual({
        "com.coplaydev.unity-mcp": after,
      });
    }
  });

  it("leaves a folder without a project alone", async () => {
    expect((await setupEngineProject("unity", root, host)).ok).toBe(false);
    expect((await setupEngineProject("unity", "relative", host)).ok).toBe(false);
    expect(await NodeFSP.readdir(root)).toEqual([]);
  });
});

describe("Unreal", () => {
  const createProject = async (content: object) => {
    const file = NodePath.join(root, "My World", "World.uproject");
    await write(file, JSON.stringify(content, null, "\t"));
    return file;
  };
  const settingsOf = (file: string) =>
    NodePath.join(
      NodePath.dirname(file),
      "Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini",
    );

  it("lists the editor's recent projects and sets one up", async () => {
    const file = await createProject({
      EngineAssociation: "5.8",
      Plugins: [
        { Name: "Other", Enabled: false },
        { Name: "AllToolsets", Enabled: false, TargetAllowList: ["Editor"] },
      ],
    });
    await write(
      settingsOf(file),
      "[A]\r\nx=1\r\n\r\n[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]\r\nbAutoStartServer=False\r\nServerPortNumber=8100\r\n\r\n[B]\r\ny=2\r\n",
    );
    await write(
      NodePath.join(root, "local/UnrealEngine/5.8/Saved/Config/WindowsEditor/EditorSettings.ini"),
      `RecentlyOpenedProjectFiles=(ProjectName="${file.replaceAll("\\", "/")}",LastOpenTime=2026.11.16-06.04.52)\r\n`,
    );
    const listed = { path: file, name: "World", version: "5.8" };
    expect((await listEngineProjects("unreal", host)).projects).toEqual([
      { ...listed, ready: false },
    ]);

    expect(await setupEngineProject("unreal", NodePath.dirname(file), host, closed)).toEqual({
      ok: true,
      url: "http://127.0.0.1:8100/mcp",
    });
    const project = await read(file);
    expect(project).toContain('\n\t"EngineAssociation"');
    expect(JSON.parse(project).Plugins).toEqual([
      { Name: "Other", Enabled: false },
      { Name: "AllToolsets", Enabled: true, TargetAllowList: ["Editor"] },
      { Name: "ModelContextProtocol", Enabled: true },
    ]);
    expect(await read(settingsOf(file))).toBe(
      "[A]\r\nx=1\r\n\r\n[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]\r\nbAutoStartServer=True\r\nServerPortNumber=8100\r\n\r\n[B]\r\ny=2\r\n",
    );
    expect((await listEngineProjects("unreal", host)).projects).toEqual([
      { ...listed, ready: true },
    ]);
  });

  it("creates the settings of a project that was never opened", async () => {
    const file = await createProject({ EngineAssociation: "5.10" });
    expect(await setupEngineProject("unreal", file, host, closed)).toEqual({
      ok: true,
      url: "http://127.0.0.1:8000/mcp",
    });
    expect(await read(settingsOf(file))).toBe(
      "[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]\nbAutoStartServer=True\n",
    );
  });

  it("keeps UTF-16 settings in UTF-16", async () => {
    const file = await createProject({ EngineAssociation: "5.8" });
    await write(settingsOf(file), Buffer.from("\uFEFF[A]\r\nname=Käse\r\n", "utf16le"));
    await setupEngineProject("unreal", file, host, closed);
    const settings = await NodeFSP.readFile(settingsOf(file), "utf16le");
    expect(settings.startsWith("\uFEFF[A]\r\nname=Käse\r\n\r\n[/Script/")).toBe(true);
  });

  it("changes nothing for an old engine or while the editor runs", async () => {
    const old = await createProject({ EngineAssociation: "5.6" });
    const before = await read(old);
    expect((await setupEngineProject("unreal", old, host, closed)).ok).toBe(false);
    expect(await read(old)).toBe(before);

    const file = await createProject({ EngineAssociation: "5.8" });
    const running = await setupEngineProject("unreal", file, host, () => Promise.resolve(true));
    expect(running.ok).toBe(false);
    expect(await NodeFSP.readdir(NodePath.dirname(file))).toEqual(["World.uproject"]);
  });
});
