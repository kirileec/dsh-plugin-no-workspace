# No Workspace · 无工作区

[English](README.en.md) · [npm](https://www.npmjs.com/package/dsh-plugin-no-workspace)

点 [DSH](https://github.com/deepseek-ai/deepseek-harness) 侧栏顶部的 **新建会话** 就能直接聊，不用选工作区。

![选择无工作区后，收起项目也能看到这次会话](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-no-workspace/ac4ab52d78241701f956c71273d5870faa67bddc/assets/no-workspace-demo.gif)

## 安装

```bash
dsh plugin --profile desktop add dsh-plugin-no-workspace
```

网页版把 `desktop` 换成 `web`。安装后重启 DSH。

写到一半才发现选错了工作区？点输入框上方的工作区名称，选 **无工作区**，草稿会保留。

## 配置

插件有一个配置项 `directory`：独立会话的执行目录。

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `directory` | 空 | 为空时使用系统文档目录下的 `DSH_NO_WORKSPACE` 文件夹，缺失时自动创建。填写完整路径后改用该目录，首次使用时校验并创建。系统文档目录无法解析或不可用时，回退到主目录下的 `DSH_NO_WORKSPACE`。 |

`directory` 是 volatile 字段，改动即时生效，不需要重启插件。修改方式：

- 插件管理页：配置表单出现在两处，bundle 详情页内联一块，组件行详情页一块（行上有「配置」控件）。表单提供「保存」和「恢复默认」，保存直接写 profile 并即时生效。
- 编辑 profile 的 `cordis.patch.yml`，加一条按 id 命中的覆盖：

```yaml
- id: no-workspace
  name: dsh-plugin-no-workspace
  config:
    directory: 'D:\dsh-scratch'
```

配置 schema 依赖 `@deepseek-ai/schemastery`（peer 依赖，`>=3.18.3 <4.0.0`），DSH 宿主自带该包，无需单独安装。

### 目录迁移

插件会把上次实际使用的目录记在 `$DSH_HOME/storages/dsh-plugin-no-workspace/state.json`。目录改变后（改配置、重启宿主都算），下一次创建独立会话时，旧目录的顶层内容会自动迁移到新目录：

- 同名条目不覆盖：新目录里已有的同名条目保持不动，旧条目留在原目录，迁移报告里记为跳过
- 旧目录本身保留，不会删除：已有会话的执行目录还指着它。旧目录清空后可以手动删掉
- 迁移是尽力而为：某个条目失败不影响其他条目，也不阻塞建会话，失败原因进迁移报告
- 迁移报告可以在 `GET /no-workspace/status` 里查看，包含移动、跳过、失败的条目清单

注意：已有会话的执行目录写在会话头里，迁移不会改写。老会话仍在旧目录里运行，新会话用新目录。想让老会话换目录，用 `working_directory` 工具。
