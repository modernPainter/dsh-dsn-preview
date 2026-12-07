# dsh-dsn-preview 对接 API

> 本文档供外部插件（如 `@huaqiu/dsh-tool-ecad-selection`）消费使用。

## 0. 两种启动场景

| 场景 | 入口 | 说明 |
|---|---|---|
| **DSH 宿主内** | `window.__ModuleLoader__` 自动注册 | package.json 的 `dsh.client` 声明后，DSH 宿主加载 client bundle 时自动调 `ModuleLoader.load`，factory 返回 `{ apply, mount, default }` |
| **独立预览页面** | `DSN_PREVIEW.mount({ dsnText, container })` | host.js 注册的 `/dsn-preview/view` 路由用这个方式，HTML 直接 `<script src="/dsn-preview/client.js">` |

两种场景代码完全相同，靠 `window.__ModuleLoader__` 是否存在自动分流。

---

## 1. 创建实例（DSH 宿主推荐方式）

DSH 宿主通过 ModuleLoader 拿到 `{ apply }` 后：

```js
const api = window.__ModuleLoader__.get('@huaqiu/dsh-dsn-preview');

// ctx 由 DSH 宿主构造，apply 会把实例 API 挂到 ctx 上（带 Dsn 前缀）
const ctx = {
  container: document.getElementById('preview-host'),
  dsnText: '...dsn 文件全文...',
  onSelectionChange: (sel) => { /* 见第 2 节 */ }
};
const wrap = api.apply(ctx);
// 现在 ctx 上也能直接用 ctx.getDsnSelection() / ctx.setDsnSelection(...) / ctx.destroyDsn()
```

或者直接构造函数：

```js
const wrap = api.mount({ dsnText: '...', container: '#app' });
// mount 内部就是调 apply
```

## 2. 选择事件（对外输出）

用户在画布上单击、框选、右键"全选"时触发。**只在用户主动操作时触发**，外部调用设置选中不会触发，避免回环。

```js
onSelectionChange: (sel) => { /* ... */ }
```

**sel 数据结构：**

| 字段 | 类型 | 说明 |
|---|---|---|
| `indices` | `number[]` | 选中元件在 `data.components` 里的下标 |
| `refs` | `string[]` | 选中元件的 refdes（如 `['U1','C3']`） |
| `components` | `ComponentInstance[]` | 选中元件完整对象（含 x/y/side/rotation） |
| `wireIndices` | `number[]` | 选中走线在 `data.wires` 里的下标 |
| `viaIndices` | `number[]` | 选中过孔在 `data.vias` 里的下标 |

示例：

```js
{
  indices: [0, 14, 82],
  refs: ['U1', 'C3', 'R7'],
  components: [/* ComponentInstance, 共 3 个 */],
  wireIndices: [41, 98, 205],
  viaIndices: [12]
}
```

## 3. ctx 实例 API（全部带 Dsn 前缀，避免跨插件命名冲突）

`api.apply(ctx)` 之后，ctx 上自动挂载以下方法。同时返回的 `wrap` 元素上也有同名方法（不带 Dsn 前缀），两种方式任选。

| ctx 方法 | 等价 wrap 方法 | 说明 |
|---|---|---|
| `ctx.getDsnSelection()` | `wrap.getSelection()` | 返回当前选中，结构同 `onSelectionChange` 的 sel，同步可随时调 |
| `ctx.setDsnSelection(sel)` | `wrap.setSelection(sel)` | 外部同步选中，立刻高亮。**不触发** `onSelectionChange`，防止回环 |
| `ctx.clearDsnSelection()` | `wrap.clearSelection()` | 等价于 `setSelection({})`，清空全部选中 |
| `ctx.destroyDsn()` | `wrap.destroy()` | 卸载并释放 PIXI、ResizeObserver、事件监听。宿主页面切换时应调用 |

**setDsnSelection 参数示例：**

```js
ctx.setDsnSelection({
  indices: [0, 5, 12],   // 元件下标，可只传关心的类型
  wireIndices: [3],       // 走线下标（可选）
  viaIndices: []         // 过孔下标（可选）
});
```

没传的类型保持不变，要清空某类就传空数组。

## 4. 典型对接流程（dsh-tool-ecad-selection 视角）

```
     dsn-preview (A)          dsh-tool-ecad-selection          dsn-preview (B)
     ─────────────            ─────────────────────            ─────────────
用户框选 → emitSelection → onSelectionChange 回调
                                  │
                                  ├─ 广播选择事件到事件总线
                                  │
                                  ↓ 收到广播
                              ctxB.setDsnSelection(sel)
                                  │
                                  ↓
                              画布 B 高亮同步
```

关键点：
- **输出**：A 实例的 `onSelectionChange` 提供原始事件
- **输入**：B 实例的 `ctx.setDsnSelection(sel)` 或 `wrap.setSelection(sel)` 接收外部同步
- **回环保护**：`setDsnSelection` 内部不触发 `onSelectionChange`

## 5. wrap 上的其他内部属性（仅供调试）

| 属性 | 类型 | 说明 |
|---|---|---|
| `wrap.__selection` | `SelectionData` | 当前选择，和 `getSelection()` 返回值相同 |

> `__` 前缀表示内部约定，可能变动。对外稳定 API 是 `ctx.getDsnSelection / setDsnSelection / clearDsnSelection / destroyDsn` 和 `wrap` 上对应的同名方法（不带 Dsn 前缀）。
