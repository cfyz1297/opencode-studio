declare module "qrcode-generator" {
  interface QrCode {
    addData(data: string): void
    make(): void
    createSvgTag(options?: any): string
    createDataURL(cellSize?: number, margin?: number): string
  }
  function qrcode(typeNumber: number, errorCorrectionLevel: "L" | "M" | "Q" | "H"): QrCode
  export default qrcode
}
