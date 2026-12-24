// public/js/stream-sender.js - High-throughput streaming uploader for files of any size
class StreamSender {
  constructor(options = {}) {
    this.chunkSize = options.chunkSize || 4 * 1024 * 1024; // 4MB chunks
    this.activeTransfers = new Map(); // transferId -> { isPaused, isCancelled }
  }

  // Format bytes to human readable format
  static formatBytes(bytes) {
    if (!bytes || bytes <= 0 || !isFinite(bytes)) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    if (i === 0) return `${Math.round(bytes)} B`;
    return (bytes / Math.pow(k, i)).toFixed(i >= 2 ? 2 : 1) + ' ' + sizes[i];
  }

  // Format seconds to mm:ss or hh:mm:ss
  static formatDuration(seconds) {
    if (!seconds || seconds <= 0 || !isFinite(seconds)) return '--:--';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) {
      return `${h}h ${m < 10 ? '0' : ''}${m}m`;
    }
    return `${m < 10 ? '0' : ''}${m}m ${s < 10 ? '0' : ''}${s}s`;
  }

  // Initiate transfer session with server
  async initiateTransfer(senderName, files, targetId = null, senderId = null, isStaged = false, senderType = 'windows') {
    const fileMetadata = files.map(file => ({
      id: 'f_' + Math.random().toString(36).substring(2, 10),
      name: file.name,
      size: file.size,
      type: file.type || 'application/octet-stream',
      lastModified: file.lastModified || 0,
    }));

    const direction = isStaged || senderType === 'windows' ? 'pc_to_phone' : 'phone_to_pc';

    const res = await fetch('/api/transfer/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderId,
        senderName: senderName || 'Peer Device',
        targetId,
        files: fileMetadata,
        isStaged: !!isStaged,
        direction,
        senderType,
      }),
    });

    if (!res.ok) throw new Error('Transfer request failed');
    const data = await res.json();
    const serverFiles = Array.isArray(data.files) ? data.files : [];
    const mergedFiles = fileMetadata.map(meta => {
      const match = serverFiles.find(sf => sf.id === meta.id);
      return {
        ...meta,
        resumeOffset: match && match.resumeOffset > 0 ? match.resumeOffset : 0,
      };
    });
    return {
      transferId: data.transferId,
      status: data.status,
      autoAccepted: !!data.autoAccepted,
      files: mergedFiles,
    };
  }

  // Stream a single file of any size (1MB to 100GB+) chunk-by-chunk
  async uploadFile(transferId, file, fileMeta, onProgress = () => {}, isStaged = false) {
    const totalBytes = file.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / this.chunkSize));
    let chunkIndex = 0;
    let offset = 0;

    // Start from server-provided resume offset if resuming a previously interrupted upload
    if (fileMeta.resumeOffset && fileMeta.resumeOffset > 0 && fileMeta.resumeOffset < totalBytes) {
      offset = fileMeta.resumeOffset;
      chunkIndex = Math.floor(offset / this.chunkSize);
      console.log(`Resuming upload for ${file.name} from byte offset ${offset}`);
    }

    // Check for resumable progress from server status endpoint
    try {
      const statusRes = await fetch(`/api/transfer/status/${transferId}/${fileMeta.id}`);
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        if (statusData.bytesReceived && statusData.bytesReceived > offset && statusData.bytesReceived < totalBytes) {
          offset = statusData.bytesReceived;
          chunkIndex = Math.floor(offset / this.chunkSize);
          console.log(`Resuming upload for ${file.name} from byte offset ${offset}`);
        }
      }
    } catch (e) {
      // Fall back to existing offset if status check fails
    }

    const control = { isPaused: false, isCancelled: false, abortController: null };
    this.activeTransfers.set(transferId, control);

    if (offset > 0 && totalBytes > 0) {
      onProgress({
        fileId: fileMeta.id,
        fileName: file.name,
        bytesReceived: offset,
        totalBytes,
        percent: Math.min(100, (offset / totalBytes) * 100).toFixed(1),
        speed: 0,
        speedStr: 'Resuming...',
        eta: 0,
        etaStr: '--:--',
        chunkIndex,
        totalChunks,
      });
    }

    let lastTime = performance.now();
    let lastBytes = offset;
    let smoothedSpeed = 0;

    // Handle 0-byte files by sending a single empty final chunk
    const uploadChunkOnce = async (startOffset, endOffset, isLast) => {
      const chunkBlob = file.slice(startOffset, endOffset);
      let retries = 0;
      let success = false;
      while (!success && retries < 3 && !control.isCancelled) {
        const controller = new AbortController();
        control.abortController = controller;
        try {
          const res = await fetch('/api/transfer/chunk', {
            method: 'POST',
            headers: {
              'x-transfer-id': transferId,
              'x-file-id': fileMeta.id,
              'x-file-name': encodeURIComponent(file.name),
              'x-file-size': totalBytes.toString(),
              'x-chunk-index': chunkIndex.toString(),
              'x-total-chunks': totalChunks.toString(),
              'x-chunk-offset': startOffset.toString(),
              'x-is-last': isLast ? 'true' : 'false',
              'x-is-staged': isStaged ? 'true' : 'false',
              'Content-Type': 'application/octet-stream',
            },
            body: chunkBlob,
            signal: controller.signal,
          });

          if (res.status === 410) {
            const err = new Error('Transfer was cancelled or rejected');
            err.noRetry = true;
            throw err;
          }
          if (!res.ok) throw new Error(`Chunk ${chunkIndex} HTTP ${res.status}`);
          success = true;
        } catch (err) {
          if (control.isCancelled || err.name === 'AbortError') return false;
          if (err.noRetry) throw err;
          retries++;
          console.warn(`Chunk ${chunkIndex} upload error, retry ${retries}/3:`, err.message);
          if (retries >= 3) throw err;
          await new Promise(r => setTimeout(r, 1000 * retries));
        } finally {
          if (control.abortController === controller) {
            control.abortController = null;
          }
        }
      }
      return success;
    };

    if (totalBytes === 0 && !control.isCancelled) {
      const ok = await uploadChunkOnce(0, 0, true);
      if (ok) {
        onProgress({
          fileId: fileMeta.id,
          fileName: file.name,
          bytesReceived: 0,
          totalBytes: 0,
          percent: '100.0',
          speed: 0,
          speedStr: '0 B/s',
          eta: 0,
          etaStr: '--:--',
          chunkIndex: 1,
          totalChunks: 1,
        });
      }
      this.activeTransfers.delete(transferId);
      return { success: ok && !control.isCancelled, offset: 0 };
    }

    while (offset < totalBytes && !control.isCancelled) {
      while (control.isPaused) {
        await new Promise(r => setTimeout(r, 500));
        if (control.isCancelled) break;
      }
      if (control.isCancelled) break;

      const chunkEnd = Math.min(offset + this.chunkSize, totalBytes);
      const isLast = chunkEnd >= totalBytes;

      const ok = await uploadChunkOnce(offset, chunkEnd, isLast);
      if (!ok) break;

      offset = chunkEnd;
      chunkIndex++;

      // Progress & Speed calculations
      const now = performance.now();
      const timeDelta = (now - lastTime) / 1000;
      if (timeDelta >= 0.25 || isLast) {
        const bytesDelta = offset - lastBytes;
        const instantSpeed = timeDelta > 0 ? bytesDelta / timeDelta : 0;
        smoothedSpeed = smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.7 + instantSpeed * 0.3;

        const remainingBytes = totalBytes - offset;
        const eta = smoothedSpeed > 0 ? Math.round(remainingBytes / smoothedSpeed) : 0;

        onProgress({
          fileId: fileMeta.id,
          fileName: file.name,
          bytesReceived: offset,
          totalBytes,
          percent: Math.min(100, (offset / totalBytes) * 100).toFixed(1),
          speed: smoothedSpeed,
          speedStr: StreamSender.formatBytes(smoothedSpeed) + '/s',
          eta,
          etaStr: StreamSender.formatDuration(eta),
          chunkIndex,
          totalChunks,
        });

        lastTime = now;
        lastBytes = offset;
      }
    }

    this.activeTransfers.delete(transferId);
    return { success: !control.isCancelled, offset };
  }

  pause(transferId) {
    const c = this.activeTransfers.get(transferId);
    if (c) c.isPaused = true;
  }

  resume(transferId) {
    const c = this.activeTransfers.get(transferId);
    if (c) c.isPaused = false;
  }

  cancel(transferId) {
    const c = this.activeTransfers.get(transferId);
    if (c) {
      c.isCancelled = true;
      c.isPaused = false;
      if (c.abortController) {
        try { c.abortController.abort(); } catch (e) {}
      }
    }
  }
}

window.StreamSender = StreamSender;
