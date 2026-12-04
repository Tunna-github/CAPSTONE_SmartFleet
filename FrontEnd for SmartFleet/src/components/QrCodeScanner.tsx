import { useEffect, useRef, useState } from "react";

export default function QrCodeScanner({ label, onScan, disabled, camera, setCamera }: {
    label: string; onScan: (code: string) => void; disabled?: boolean;
    camera: boolean; setCamera: (active: boolean) => void;
}) {
    const [error, setError] = useState("");
    const video = useRef<HTMLVideoElement>(null);
    const alive = useRef(true);
    const onScanRef = useRef(onScan);
    const setCameraRef = useRef(setCamera);
    onScanRef.current = onScan;
    setCameraRef.current = setCamera;

    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
    }, []);

    useEffect(() => {
        if (!camera || disabled) return;
        let stopped = false;
        let timer: number | undefined;
        let stream: MediaStream | undefined;
        const element = video.current;
        function stop() {
            stopped = true;
            window.clearTimeout(timer);
            stream?.getTracks().forEach(track => track.stop());
            if (element) element.srcObject = null;
        }
        async function start() {
            if (!element) return;
            try {
                const { default: decode } = await import("jsqr");
                if (stopped) return;
                stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
                if (stopped) { stop(); return; }
                element.srcObject = stream;
                await element.play();
                const canvas = document.createElement("canvas");
                const context = canvas.getContext("2d", { willReadFrequently: true });
                if (!context) throw new Error("Canvas unavailable");
                const drawing = context;
                function scan() {
                    if (!element || stopped) return;
                    if (element.videoWidth && element.videoHeight) {
                        const scale = Math.min(1, 800 / Math.max(element.videoWidth, element.videoHeight));
                        canvas.width = Math.round(element.videoWidth * scale);
                        canvas.height = Math.round(element.videoHeight * scale);
                        drawing.drawImage(element, 0, 0, canvas.width, canvas.height);
                        const pixels = drawing.getImageData(0, 0, canvas.width, canvas.height);
                        const value = decode(pixels.data, pixels.width, pixels.height)?.data.trim();
                        if (value) {
                            stop();
                            setCameraRef.current(false);
                            if (value.length <= 150) onScanRef.current(value);
                            else setError("This QR code exceeds 150 characters.");
                            return;
                        }
                    }
                    timer = window.setTimeout(scan, 150);
                }
                scan();
            } catch {
                if (!stopped) {
                    setError("Could not open the camera. Check camera permissions or scan a QR photo.");
                    setCameraRef.current(false);
                }
                stop();
            }
        }
        void start();
        return stop;
    }, [camera, disabled]);

    async function scanImage(file: File) {
        setError("");
        let image: ImageBitmap | undefined;
        try {
            const { default: decode } = await import("jsqr");
            image = await createImageBitmap(file);
            if (!alive.current) return;
            const canvas = document.createElement("canvas");
            const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
            canvas.width = Math.round(image.width * scale);
            canvas.height = Math.round(image.height * scale);
            const drawing = canvas.getContext("2d");
            if (!drawing) throw new Error("Canvas unavailable");
            drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
            const pixels = drawing.getImageData(0, 0, canvas.width, canvas.height);
            const value = decode(pixels.data, pixels.width, pixels.height)?.data.trim();
            if (!value || value.length > 150) {
                setError("No readable QR code up to 150 characters was found in this photo.");
                return;
            }
            onScanRef.current(value);
        } catch {
            if (alive.current) setError("Could not read the photo. Try another image or type the code.");
        } finally {
            image?.close();
        }
    }

    return <div className="mt-2 space-y-2">
        <div className="flex flex-wrap gap-2">
            <button type="button" className="sf-button" disabled={disabled} onClick={() => {
                setError("");
                if (!camera && !navigator.mediaDevices?.getUserMedia) {
                    setError("Live camera scanning requires HTTPS or localhost. Scan a QR photo or type the code.");
                    return;
                }
                setCamera(!camera);
            }}>{camera ? "Stop camera" : "Scan " + label + " with camera"}</button>
            <label className="sf-button relative focus-within:outline focus-within:outline-2">
                Scan {label} photo
                <input type="file" accept="image/*" className="sr-only" disabled={disabled}
                    onChange={event => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file) { setCamera(false); void scanImage(file); }
                    }} />
            </label>
        </div>
        {camera && !disabled && <video ref={video} aria-label={label + " camera preview"} muted playsInline className="w-full max-h-56 rounded bg-black" />}
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    </div>;
}
