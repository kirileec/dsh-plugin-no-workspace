import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { createRoot } from 'react-dom/client';

const tick = () => new Promise(resolve => setImmediate(resolve));

// Minimal plugin client harness: captures slot registrations and exposes a
// fake settings form service for the configuration page.
function harness(t, { configForms, locale = 'zh' } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://qa.test/' });
  dom.window.document.documentElement.lang = locale;
  let plugin;
  dom.window.__ModuleLoader__ = { load({ factory }) { plugin = factory(() => React); } };
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    MutationObserver: dom.window.MutationObserver, queueMicrotask,
    console: { warn() {}, error() {}, log() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, sessionId: 'created' }) }),
  });

  const registrations = [];
  const slots = {
    inject(_name, register) { return register(); },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
    entries: () => [],
    subscribe: () => () => {},
  };
  const ctx = {
    effect(setup) { return setup(); },
    get: (name) => (name === 'configForms' ? configForms : undefined),
    sessions: {
      list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} },
      retain: () => ({ binding: { sessionId: 's' }, release() {} }),
    },
    conversation: { input: { requestDraftInitialization: () => 'applied' } },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }), subscribe: () => () => {} } },
    uiWorkspace: { startSession: () => 'native', openSession() {}, notify() {} },
    slots,
  };
  const dispose = plugin.apply(ctx);
  t.after(() => { dispose(); dom.window.close(); });

  const row = registrations.find(entry => entry.options.name === 'plugins.row.config');
  const bundle = registrations.find(entry => entry.options.name === 'plugins.bundle.config');

  function mount(component) {
    const previous = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']
      .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    Object.assign(globalThis, {
      window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    React.act(() => root.render(React.createElement(component)));
    t.after(() => {
      React.act(() => root.unmount());
      for (const [key, descriptor] of Object.entries(previous)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    });
    return {
      container,
      input: () => container.querySelector('input'),
      buttons: () => [...container.querySelectorAll('button')],
      status: () => container.querySelector('[role="status"]')?.textContent ?? null,
      // jsdom 29 does not delegate synthetic input/change events to React 18.
      // Call the input's React props handler directly; the DOM wiring belongs
      // to React, the handler and the save flow belong to the plugin.
      type: async (value) => {
        const input = container.querySelector('input');
        const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
        assert.ok(propsKey, 'the rendered input carries React props');
        await React.act(async () => {
          input[propsKey].onChange({ target: { value } });
          await tick();
        });
      },
      click: async (index) => {
        await React.act(async () => {
          container.querySelectorAll('button')[index].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
          await tick();
        });
      },
    };
  }

  return { registrations, row, bundle, mount, document: dom.window.document };
}

function fakeForms({ directory = '' } = {}) {
  let snapshot = { status: 'ok', value: { directory }, revision: 1, writable: true };
  const listeners = new Set();
  const mutates = [];
  let mutateResult = true;
  const controller = {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    mutate: async (ops) => {
      mutates.push(ops);
      if (mutateResult) snapshot = { ...snapshot, value: { directory: ops.find(op => op.op === 'set')?.value ?? '' }, revision: snapshot.revision + 1 };
      for (const fn of [...listeners]) fn();
      return mutateResult;
    },
  };
  return {
    mutates,
    controllers: [],
    service: {
      describe: () => ({
        getSnapshot: () => ({ view: { namespaces: [{ ns: 'no-workspace', value: {}, schema: {} }] } }),
        subscribe: () => () => {},
      }),
      get: (id) => (id === 'no-workspace' ? controller : undefined),
    },
    reject: () => { mutateResult = false; },
    controller,
  };
}

test('the plugin registers its configuration under both Plugins-page slots', t => {
  const h = harness(t, { configForms: fakeForms().service });
  assert.ok(h.row, 'a plugins.row.config registration exists');
  assert.equal(h.row.options.key, 'dsh-plugin-no-workspace#no-workspace');
  assert.ok(h.bundle, 'a plugins.bundle.config registration exists');
  assert.equal(h.bundle.options.key, 'dsh-plugin-no-workspace');
  assert.equal(h.row.component, h.bundle.component, 'both surfaces share one component');
});

test('the form shows the current directory and saves an absolute path', async t => {
  const forms = fakeForms({ directory: '' });
  const h = harness(t, { configForms: forms.service });
  const view = h.mount(h.row.component);
  assert.equal(view.input().value, '');
  assert.match(view.container.textContent, /无工作区执行目录/);

  await view.type('D:\\scratch');
  await view.click(0);
  assert.deepEqual(JSON.parse(JSON.stringify(forms.mutates.at(-1))), [{ op: 'set', path: ['directory'], value: 'D:\\scratch' }]);
  assert.equal(view.status(), '已保存');
});

test('a refused write reports the conflict instead of claiming success', async t => {
  const forms = fakeForms();
  forms.reject();
  const h = harness(t, { configForms: forms.service });
  const view = h.mount(h.row.component);
  await view.type('/home/user/scratch');
  await view.click(0);
  assert.equal(forms.mutates.length, 1);
  assert.equal(view.status(), '配置已被其他地方修改，重试即可');
});

test('a relative path is refused before any write', async t => {
  const forms = fakeForms();
  const h = harness(t, { configForms: forms.service });
  const view = h.mount(h.row.component);
  await view.type('./scratch');
  await view.click(0);
  assert.equal(forms.mutates.length, 0);
  assert.match(view.status(), /完整路径/);
});

test('restore default clears the configured directory', async t => {
  const forms = fakeForms({ directory: 'D:\\scratch' });
  const h = harness(t, { configForms: forms.service });
  const view = h.mount(h.row.component);
  assert.equal(view.input().value, 'D:\\scratch');
  await view.click(1);
  assert.deepEqual(JSON.parse(JSON.stringify(forms.mutates.at(-1))), [{ op: 'unset', path: ['directory'] }]);
  assert.equal(view.status(), '已保存');
});

test('the form falls back to a notice when the settings service is absent', async t => {
  const h = harness(t, { configForms: undefined });
  const view = h.mount(h.row.component);
  assert.equal(view.input(), null);
  assert.match(view.container.textContent, /配置表单不可用/);
});

test('English locale renders English labels', async t => {
  const h = harness(t, { configForms: fakeForms().service, locale: 'en' });
  const view = h.mount(h.row.component);
  assert.match(view.container.textContent, /Standalone working directory/);
  assert.equal(view.buttons()[0].textContent, 'Save');
});
