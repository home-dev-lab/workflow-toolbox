type Props = { children?: Array<Node | string>; [key: string]: unknown }
type Node = { name?: string; props: Props }

export function namedComponent(name: string) {
  return (props: Props = {}) => ({ name, props })
}
