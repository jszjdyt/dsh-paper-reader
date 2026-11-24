/**
 * 假的 React + 假 DOM 渲染冒烟：在没有浏览器的环境里把 client.js 实际渲染一遍，
 * 专门抓「元素类型非法（React #130）/ 渲染期抛错」这类会让面板白屏的问题。
 *
 * 做法：用最小 React 兼容层（h/useState/useEffect/useRef/useMemo/useLayoutEffect/Component/Fragment），
 * 通过 window.__ModuleLoader__ 载入工厂 → apply() 捕获槽组件 → 以初始 state 递归渲染整棵树。
 * 渲染过程中 createElement 对 type 做严格校验：只允许字符串（宿主标签）、函数（组件）、Symbol（Fragment）；
 * 传入对象会立刻报 "invalid element type (React #130)" 并带组件路径栈。
 *
 * 运行：node test/render-smoke.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT_FILE = fileURLToPath(new URL('../client.js', import.meta.url))

// ---------------------------------------------------------------------------
// 最小 React 兼容层
// ---------------------------------------------------------------------------

const FRAGMENT = Symbol('react.fragment')
let renderedCount = 0
const componentStack = []

function short(value) {
  try {
    if (value === null) return 'null'
    if (typeof value === 'object') {
      const ctor = value && value.constructor && value.constructor.name
      return `object${ctor && ctor !== 'Object' ? '(' + ctor + ')' : ''} keys=${Object.keys(value).slice(0, 8).join(',')}`
    }
    return String(value).slice(0, 80)
  } catch {
    return '<unprintable>'
  }
}

function createElement(type, props, ...children) {
  let normalized = { ...(props || {}) }
  if (children.length > 0) normalized.children = children.length === 1 ? children[0] : children
  if (typeof type === 'string') return { __el: 'host', type, props: normalized }
  if (typeof type === 'function') return { __el: 'comp', type, props: normalized }
  if (typeof type === 'symbol') return { __el: 'fragment', type, props: normalized }
  throw new Error(`invalid element type (React #130): ${typeof type} ${short(type)}\n  at ${componentStack.join(' > ') || '(root)'}`)
}

function useState(initial) {
  const value = typeof initial === 'function' ? initial() : initial
  return [value, () => {}]
}
function useEffect() {}
function useLayoutEffect() {}
function useInsertionEffect() {}
function useRef(initial) {
  return { current: initial }
}
function useMemo(factory) {
  return factory()
}
function useCallback(callback) {
  return callback
}
function useReducer(reducer, initial) {
  const arg = arguments.length > 1 ? initial : undefined
  const value = typeof arg === 'function' ? arg() : arg
  return [value, () => {}]
}
function useContext(context) {
  return context && context._defaultValue
}
function createContext(defaultValue) {
  return { _defaultValue: defaultValue, Provider: FRAGMENT, Consumer: FRAGMENT }
}

class Component {
  constructor(props) {
    this.props = props || {}
  }
  setState(update) {
    if (typeof update === 'function') update(this.state || {})
  }
  forceUpdate() {}
}

const React = {
  createElement,
  Fragment: FRAGMENT,
  Component,
  useState,
  useEffect,
  useLayoutEffect,
  useInsertionEffect,
  useRef,
  useMemo,
  useCallback,
  useReducer,
  useContext,
  createContext,
  memo: (component) => component,
  forwardRef: (render) => render,
  Children: { map: (children, fn) => mapChildren(children, fn), toArray: (children) => toArray(children) },
}

function toArray(children) {
  if (children === null || children === undefined || children === false || children === true) return []
  return Array.isArray(children) ? children.flatMap(toArray) : [children]
}
function mapChildren(children, fn) {
  return toArray(children).map(fn)
}

// ---------------------------------------------------------------------------
// 假 window / document / navigator
// ---------------------------------------------------------------------------

let moduleFactory = null
const store = new Map()
const localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
}

globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      moduleFactory = definition.factory
    },
  },
  localStorage,
  addEventListener() {},
  removeEventListener() {},
  getSelection: () => null,
  innerWidth: 1280,
  innerHeight: 900,
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (...args) => clearTimeout(...args),
}
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
  head: { appendChild() {}, removeChild() {} },
  body: { appendChild() {}, removeChild() {} },
}
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => {} } }, configurable: true })

// ---------------------------------------------------------------------------
// 载入 client.js → 捕获槽组件
// ---------------------------------------------------------------------------

const source = readFileSync(CLIENT_FILE, 'utf8')
// 顶层是 IIFE + window.__ModuleLoader__ 分支，直接执行即可（不会真的挂载）
new Function(source)()

assert.ok(moduleFactory, 'client.js 应通过 window.__ModuleLoader__.load 注册工厂')
const module = moduleFactory((name) => {
  if (name === 'react') return React
  throw new Error(`client.js 不应 require('${name}')（只允许 react）`)
})
assert.equal(module.name, 'dsh-paper-reader')
assert.ok(Array.isArray(module.inject), '工厂应返回 inject 数组')

const captured = new Map()
const disposable = () => {}
const fakeCtx = {
  slots: {
    inject(_slot, callback) {
      callback()
      return disposable
    },
    register(definition, component) {
      const key = definition.name + ':' + (definition.key || definition.id || '')
      captured.set(key, component)
      return disposable
    },
  },
  locale: {
    register() {
      return disposable
    },
    bind() {
      return (key) => key
    },
  },
  effect(callback) {
    callback()
    return disposable
  },
  get() {
    return undefined
  },
}
module.apply(fakeCtx)

assert.ok(captured.size >= 2, `应捕获 main + sidebar 两个槽组件，实际 ${captured.size}`)
const sidebar = captured.get('sidebar.panellist:paper-reader')
const main = captured.get('main:paper-reader')
assert.ok(typeof sidebar === 'function', 'sidebar 图标应是组件')
assert.ok(typeof main === 'function', 'main 面板应是组件')

// ---------------------------------------------------------------------------
// 递归渲染（遇到非法 type 立即抛错）
// ---------------------------------------------------------------------------

function isClassComponent(fn) {
  return Boolean(fn && fn.prototype && typeof fn.prototype.render === 'function')
}

function walk(node, depth = 0) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, depth)
    return
  }
  if (!node || typeof node !== 'object' || !node.__el) return
  if (node.__el === 'host') {
    walk(node.props && node.props.children, depth)
    return
  }
  if (node.__el === 'fragment') {
    walk(node.props && node.props.children, depth)
    return
  }
  // comp
  const fn = node.type
  if (depth > 80) throw new Error('渲染深度超过 80，可能有组件递归自身')
  renderedCount += 1
  componentStack.push(fn.name || 'AnonymousComponent')
  try {
    if (isClassComponent(fn)) {
      const instance = new fn(node.props)
      const output = instance.render()
      walk(output, depth + 1)
    } else {
      const output = fn(node.props)
      walk(output, depth + 1)
    }
  } finally {
    componentStack.pop()
  }
}

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
    console.log(`  ✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.error(`  ✗ ${name}\n    ${error && error.stack ? error.stack.split('\n').slice(0, 8).join('\n    ') : error}`)
    process.exitCode = 1
  }
}

console.log('render smoke:')

check('sidebar 图标能渲染（size=16）', () => {
  const element = sidebar({ size: 16, active: false })
  walk(element)
})

check('主面板空态能完整渲染整棵组件树', () => {
  componentStack.length = 0
  const element = main({})
  walk(element)
  assert.ok(renderedCount >= 8, `实际只渲染了 ${renderedCount} 个组件，覆盖不足`)
})

check('渲染过程没有出现 invalid element type', () => {
  assert.ok(!componentStack.length)
})

console.log(`\n渲染组件数：${renderedCount}`)
const failed = results.filter((result) => !result.ok)
console.log(`${results.length - failed.length} passed, ${failed.length} failed`)
