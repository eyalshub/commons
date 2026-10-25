// The part of preact 10.29.8's API the dashboard uses (written here, so checkJs never reads the minified file).
export type ComponentChild = VNode<any> | string | number | bigint | boolean | null | undefined;
export type ComponentChildren = ComponentChild[] | ComponentChild;
export interface VNode<P = {}> {
  type: string | ((props: any) => any) | (new (props: any) => Component<any, any>);
  props: P & { children?: ComponentChildren };
  key: string | number | null;
}
export abstract class Component<P = {}, S = {}> {
  constructor(props?: P);
  props: Readonly<P & { children?: ComponentChildren }>;
  state: Readonly<S>;
  setState<K extends keyof S>(state: Pick<S, K> | Partial<S> | ((prev: Readonly<S>) => Pick<S, K> | Partial<S>), callback?: () => void): void;
  forceUpdate(callback?: () => void): void;
  componentDidMount?(): void;
  componentWillUnmount?(): void;
  componentDidUpdate?(previousProps: Readonly<P>, previousState: Readonly<S>): void;
  abstract render(props?: Readonly<P>, state?: Readonly<S>): ComponentChildren;
}
export function h(type: any, props: Record<string, any> | null, ...children: any[]): VNode<any>;
export const createElement: typeof h;
export function render(vnode: ComponentChild, parent: Element | DocumentFragment): void;
export const Fragment: (props: { children?: ComponentChildren }) => ComponentChildren;
