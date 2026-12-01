import { useCallback, useEffect, useRef, useState } from "react"

export type WebcamStatus = "initializing" | "ready" | "unavailable"

const MAX_CAPTURE_WIDTH = 480
const CAPTURE_QUALITY = 0.78

export function useWebcam(enabled = true) {
  const [status, setStatus] = useState<WebcamStatus>(enabled ? "initializing" : "unavailable")
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  useEffect(() => {
    if (!enabled || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setStatus("unavailable")
      return
    }

    let cancelled = false
    setStatus("initializing")

    navigator.mediaDevices
      .getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false
      })
      .then(stream => {
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop()
          return
        }
        streamRef.current = stream
        setStatus("ready")
      })
      .catch(() => {
        if (!cancelled) setStatus("unavailable")
      })

    return () => {
      cancelled = true
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) track.stop()
        streamRef.current = null
      }
    }
  }, [enabled])

  useEffect(() => {
    if (!videoElement) return
    if (status !== "ready" || !streamRef.current) {
      videoElement.srcObject = null
      return
    }
    if (videoElement.srcObject !== streamRef.current) {
      videoElement.srcObject = streamRef.current
    }
    void videoElement.play().catch(() => {})
  }, [videoElement, status])

  const capturePhoto = useCallback((): string | null => {
    if (!videoElement || status !== "ready") return null
    const width = videoElement.videoWidth
    const height = videoElement.videoHeight
    if (!width || !height || videoElement.readyState < 2) return null

    const scale = width > MAX_CAPTURE_WIDTH ? MAX_CAPTURE_WIDTH / width : 1
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))

    const canvas = document.createElement("canvas")
    canvas.width = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext("2d")
    if (!ctx) return null

    ctx.drawImage(videoElement, 0, 0, targetWidth, targetHeight)
    const dataUrl = canvas.toDataURL("image/jpeg", CAPTURE_QUALITY)
    return dataUrl.startsWith("data:image/jpeg;base64,") ? dataUrl : null
  }, [videoElement, status])

  return {
    videoRef: setVideoElement,
    status,
    capturePhoto
  }
}
