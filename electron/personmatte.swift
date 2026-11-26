// Person matte for SoloCut's in-scene B-rolls, using Apple Vision.
// Reads raw BGRA frames (width x height) on stdin and writes one 8-bit matte
// frame (outWidth x outHeight, 255 = person) per input frame on stdout.
//
// usage: personmatte <width> <height> <outWidth> <outHeight> [fast|balanced|accurate]
import CoreImage
import Foundation
import Vision

let args = CommandLine.arguments
guard args.count >= 5, let w = Int(args[1]), let h = Int(args[2]), let ow = Int(args[3]), let oh = Int(args[4]) else {
  FileHandle.standardError.write("usage: personmatte <width> <height> <outWidth> <outHeight> [fast|balanced|accurate]\n".data(using: .utf8)!)
  exit(2)
}

let request = VNGeneratePersonSegmentationRequest()
request.qualityLevel = ["fast": .fast, "accurate": .accurate][args.count > 5 ? args[5] : ""] ?? .balanced
request.outputPixelFormat = kCVPixelFormatType_OneComponent8
// A sequence handler lets Vision keep the matte steady from frame to frame.
let sequence = VNSequenceRequestHandler()
let context = CIContext(options: [.workingColorSpace: NSNull()])
let frameBytes = w * h * 4
let input = FileHandle.standardInput
let output = FileHandle.standardOutput
var matte = [UInt8](repeating: 0, count: ow * oh)

while true {
  var data = Data()
  while data.count < frameBytes {
    let chunk = input.readData(ofLength: frameBytes - data.count)
    if chunk.isEmpty { break }
    data.append(chunk)
  }
  if data.count < frameBytes { break }

  var buffer: CVPixelBuffer?
  CVPixelBufferCreate(nil, w, h, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer)
  guard let frame = buffer else { exit(1) }
  CVPixelBufferLockBaseAddress(frame, [])
  let base = CVPixelBufferGetBaseAddress(frame)!
  let rowBytes = CVPixelBufferGetBytesPerRow(frame)
  data.withUnsafeBytes { raw in
    for y in 0..<h { memcpy(base + y * rowBytes, raw.baseAddress! + y * w * 4, w * 4) }
  }
  CVPixelBufferUnlockBaseAddress(frame, [])

  try? sequence.perform([request], on: frame)
  if let mask = request.results?.first?.pixelBuffer {
    let image = CIImage(cvPixelBuffer: mask)
    let scaled = image.transformed(by: CGAffineTransform(scaleX: CGFloat(ow) / image.extent.width, y: CGFloat(oh) / image.extent.height))
    matte.withUnsafeMutableBytes { out in
      context.render(scaled, toBitmap: out.baseAddress!, rowBytes: ow, bounds: CGRect(x: 0, y: 0, width: ow, height: oh), format: .L8, colorSpace: nil)
    }
  } else {
    for i in 0..<matte.count { matte[i] = 0 }
  }
  output.write(Data(matte))
}
