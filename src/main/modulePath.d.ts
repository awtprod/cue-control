// electron-vite builds `import x from './file?modulePath'` as a separate entry and gives its path
// (for utilityProcess.fork). Same declaration as electron-vite/node.d.ts, without its other globals.
declare module '*?modulePath' {
  const path: string
  export default path
}
