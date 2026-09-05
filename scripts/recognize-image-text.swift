#!/usr/bin/env swift

import AppKit
import Foundation
import Vision

struct ImageTextEvidence: Codable {
    let path: String
    let lines: [RecognizedLine]
    let text: String
}

struct RecognizedLine: Codable {
    let text: String
    let confidence: Float
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let centerX: Double
    let centerYFromTop: Double
}

func recognize(_ rawPath: String) throws -> ImageTextEvidence {
    let path = URL(fileURLWithPath: rawPath).standardizedFileURL.path
    guard let image = NSImage(contentsOfFile: path) else {
        throw NSError(domain: "DramaFlowImageText", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "无法读取图片：\(path)"])
    }
    var proposedRect = NSRect(origin: .zero, size: image.size)
    guard let cgImage = image.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil) else {
        throw NSError(domain: "DramaFlowImageText", code: 2,
                      userInfo: [NSLocalizedDescriptionKey: "无法解码图片：\(path)"])
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    request.minimumTextHeight = 0.008
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])
    let observations = (request.results ?? []).sorted { left, right in
        if abs(left.boundingBox.midY - right.boundingBox.midY) > 0.01 {
            return left.boundingBox.midY > right.boundingBox.midY
        }
        return left.boundingBox.minX < right.boundingBox.minX
    }
    let lines = observations.compactMap { observation -> RecognizedLine? in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let box = observation.boundingBox
        return RecognizedLine(text: text, confidence: candidate.confidence,
                              x: box.minX, y: box.minY, width: box.width, height: box.height,
                              centerX: box.midX, centerYFromTop: 1 - box.midY)
    }
    return ImageTextEvidence(path: path, lines: lines,
                             text: lines.map(\.text).joined(separator: "\n"))
}

do {
    guard CommandLine.arguments.count > 1 else {
        throw NSError(domain: "DramaFlowImageText", code: 3,
                      userInfo: [NSLocalizedDescriptionKey: "usage: recognize-image-text.swift IMAGE..."])
    }
    let evidence = try CommandLine.arguments.dropFirst().map(recognize)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    FileHandle.standardOutput.write(try encoder.encode(evidence))
    FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
    exit(1)
}
