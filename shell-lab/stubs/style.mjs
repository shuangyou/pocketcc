// 宽松 style 对象：任意属性读写都不炸，未设置的读回空串（与 DOM CSSStyleDeclaration 近似）
export function looseStyle(init = {}) {
  return new Proxy(init, {
    get(t, p) {
      if (p in t) return t[p];
      return '';
    },
    set(t, p, v) {
      t[p] = v;
      return true;
    },
    has() {
      return true;
    },
  });
}
