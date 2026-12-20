# No Workspace for DSH

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-no-workspace)

Click **New Session** at the top of the [DSH](https://github.com/deepseek-ai/deepseek-harness) sidebar to start a chat without picking a workspace.

![Choosing No Workspace and collapsing the project](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-no-workspace/ac4ab52d78241701f956c71273d5870faa67bddc/assets/no-workspace-demo.gif)

## Install

```bash
dsh plugin --profile desktop add dsh-plugin-no-workspace
```

For the web app, replace `desktop` with `web`. Restart DSH after installation.

Already typing? Click the workspace name above the message box and choose **No Workspace**. Your draft stays put.

## Configuration

The plugin declares one configuration field, `directory`: the working directory for standalone conversations.

| Field | Default | Description |
| --- | --- | --- |
| `directory` | empty | When empty, a `DSH_NO_WORKSPACE` folder under the account's Documents directory is used and created when missing. A fully qualified path replaces that default; it is validated and created on first use. When the system Documents directory cannot be resolved or made usable, the plugin falls back to `DSH_NO_WORKSPACE` under the home directory. |

`directory` is a volatile field: edits apply without restarting the plugin. Ways to set it:

- Plugin Manager: the configuration form renders inline on the bundle detail page and again on the component row's detail page (the row gains a configure control). It offers Save and Restore default; saving writes the profile and applies immediately.
- Edit the profile's `cordis.patch.yml` with an id-targeted override:

```yaml
- id: no-workspace
  name: dsh-plugin-no-workspace
  config:
    directory: 'D:\dsh-scratch'
```

The configuration schema depends on `@deepseek-ai/schemastery` (peer dependency, `>=3.18.3 <4.0.0`); DSH hosts ship this package, so nothing extra is installed.

### Directory migration

The plugin remembers the last directory it actually used in `$DSH_HOME/storages/dsh-plugin-no-workspace/state.json`. When the directory changes (a configuration edit, across a host restart), the next standalone session creation moves the previous directory's top-level contents into the new one:

- Conflicting entries are never overwritten: an entry whose name already exists in the new directory stays there, the old entry remains in place, and the migration report lists it as skipped.
- The previous directory itself is retained, never deleted: existing sessions still point at it. Delete it manually once it is empty.
- Migration is best effort: one failing entry does not stop the others and does not block session creation; failure reasons go into the migration report.
- The migration report is readable at `GET /no-workspace/status`, including the moved, skipped, and failed entry lists.

Note: existing sessions record their working directory in the session header, which migration does not rewrite. Old sessions keep running in the old directory; new sessions use the new one. To move an old session, use the `working_directory` tool.
