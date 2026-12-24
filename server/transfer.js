// server/transfer.js - Production-Grade Streaming & Resumable Transfer Engine
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config.js');
const sse = require('./sse.js');

// Senior-grade filename sanitizer (cross-platform safe)
function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'unnamed_file';
  // Strip ASCII control characters (including null bytes and CR/LF)
  name = name.replace(/[\x00-\x1f]/g, '');
  // Normalize backslashes to forward slashes so Windows traversal is stripped on all OSes
  name = name.replace(/\\/g, '/');
  // Extract basename to prevent directory traversal
  name = path.basename(name);
  // Replace Windows illegal characters: < > : " / \ | ? *
  name = name.replace(/[<>:"/\\|?*]/g, '_');
  // Strip leading/trailing dots and spaces
  name = name.replace(/^[. ]+|[. ]+$/g, '');
  // Guard against Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
  const reservedRegex = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  if (reservedRegex.test(name)) {
    name = '_' + name;
  }
  if (!name) name = 'unnamed_file';
  // Truncate if exceeds safe filesystem limits (preserve extension)
  if (name.length > 240) {
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    name = base.slice(0, 240 - ext.length) + ext;
  }
  return name;
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id);
}

function computeResumeFingerprint(fileName, fileSize, lastModified, isStaged) {
  const raw = `${fileName}|${Number(fileSize) || 0}|${Number(lastModified) || 0}|${isStaged ? 'staged' : 'direct'}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

class TransferManager {
  constructor() {
    this.activeTransfers = new Map(); // transferId -> transfer object
    this.cancelledTransferIds = new Set(); // bounded set to prevent resurrection by in-flight chunks
    this.stagedFiles = new Map();     // fileId -> staged file metadata
    this.resumeIndex = new Map();     // fingerprint -> { transferId, fileId, partPath, fileName, fileSize, lastModified, isStaged, bytesReceived, updatedAt }
    this.history = [];
    this.loadHistory();
    this.loadResumeIndex();
  }

  get historyFile() {
    return path.join(config.downloadsDir, '.history.json');
  }

  get resumeIndexFile() {
    return path.join(config.tempDir, '.resume-index.json');
  }

  loadResumeIndex() {
    this.resumeIndex = new Map();
    try {
      if (fs.existsSync(this.resumeIndexFile)) {
        const raw = fs.readFileSync(this.resumeIndexFile, 'utf8');
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object') {
          for (const [k, v] of Object.entries(obj)) {
            if (v && typeof v === 'object' && v.partPath) {
              this.resumeIndex.set(k, v);
            }
          }
        }
      }
    } catch (e) {
      this.resumeIndex = new Map();
    }
  }

  saveResumeIndex() {
    try {
      if (!fs.existsSync(config.tempDir)) {
        fs.mkdirSync(config.tempDir, { recursive: true });
      }
      const obj = {};
      for (const [k, v] of this.resumeIndex.entries()) {
        obj[k] = v;
      }
      fs.writeFileSync(this.resumeIndexFile, JSON.stringify(obj, null, 2));
    } catch (e) {}
  }

  removeResumeEntry(fingerprint) {
    if (!fingerprint) return;
    if (this.resumeIndex.delete(fingerprint)) {
      this.saveResumeIndex();
    }
  }

  getResumableOffset(fingerprint, fileSize) {
    if (!fingerprint || !fileSize || fileSize <= 0) return null;
    const entry = this.resumeIndex.get(fingerprint);
    if (!entry || !entry.partPath) return null;
    const resolvedTemp = path.resolve(config.tempDir);
    const resolvedPart = path.resolve(entry.partPath);
    if (!resolvedPart.startsWith(resolvedTemp + path.sep) || !fs.existsSync(resolvedPart)) {
      this.removeResumeEntry(fingerprint);
      return null;
    }
    try {
      const partSize = fs.statSync(resolvedPart).size;
      const verifiedBytes = Math.min(Number(entry.bytesReceived) || 0, partSize);
      if (verifiedBytes > 0 && verifiedBytes < fileSize) {
        return { entry, partPath: resolvedPart, bytesReceived: verifiedBytes };
      }
    } catch (e) {}
    return null;
  }

  rememberCancelled(transferId) {
    if (!transferId) return;
    this.cancelledTransferIds.add(transferId);
    if (this.cancelledTransferIds.size > 500) {
      const oldest = this.cancelledTransferIds.values().next().value;
      this.cancelledTransferIds.delete(oldest);
    }
  }

  loadHistory() {
    try {
      if (fs.existsSync(this.historyFile)) {
        const raw = fs.readFileSync(this.historyFile, 'utf8');
        this.history = JSON.parse(raw);
        if (!Array.isArray(this.history)) this.history = [];
      }
    } catch (e) {
      this.history = [];
    }
  }

  saveHistory() {
    try {
      fs.writeFileSync(this.historyFile, JSON.stringify(this.history.slice(0, 50), null, 2));
    } catch (e) {}
  }

  addHistory(entry) {
    this.history.unshift({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      ...entry,
    });
    if (this.history.length > 50) this.history.pop();
    this.saveHistory();
  }

  deleteHistoryItem(id) {
    const initialLen = this.history.length;
    this.history = this.history.filter(item => item.id !== id);
    if (this.history.length !== initialLen) {
      this.saveHistory();
      return true;
    }
    return false;
  }

  clearHistory() {
    this.history = [];
    this.saveHistory();
    return true;
  }

  getHistory() {
    return this.history;
  }

  createTransfer(senderId, senderName, targetId, files, isStaged = false, direction = null, senderType = 'windows') {
    const transferId = crypto.randomUUID();
    const stagedFlag = !!isStaged;
    const sanitizedFiles = (files || []).map(f => {
      const fileId = isSafeId(f.id) ? f.id : crypto.randomUUID();
      const safeName = sanitizeFilename(f.name);
      const size = Math.max(0, Number(f.size) || 0);
      const lastModified = Number(f.lastModified) || 0;
      const fingerprint = f.lastModified !== undefined
        ? computeResumeFingerprint(safeName, size, lastModified, stagedFlag)
        : null;

      let bytesReceived = 0;
      if (fingerprint) {
        const resumable = this.getResumableOffset(fingerprint, size);
        if (resumable) {
          const newPartPath = path.join(config.tempDir, `${transferId}_${fileId}.part`);
          if (resumable.partPath !== newPartPath) {
            try {
              if (fs.existsSync(newPartPath)) fs.unlinkSync(newPartPath);
              fs.renameSync(resumable.partPath, newPartPath);
            } catch (e) {
              try {
                fs.copyFileSync(resumable.partPath, newPartPath);
                fs.unlinkSync(resumable.partPath);
              } catch (copyErr) {}
            }
          }
          if (fs.existsSync(newPartPath)) {
            bytesReceived = Math.min(resumable.bytesReceived, fs.statSync(newPartPath).size);
            this.resumeIndex.set(fingerprint, {
              transferId,
              fileId,
              partPath: newPartPath,
              fileName: safeName,
              fileSize: size,
              lastModified,
              isStaged: stagedFlag,
              bytesReceived,
              updatedAt: Date.now(),
            });
            this.saveResumeIndex();
          }
        }
      }

      return {
        id: fileId,
        name: safeName,
        originalName: f.name || 'unnamed_file',
        size,
        lastModified,
        fingerprint,
        type: f.type || 'application/octet-stream',
        bytesReceived,
        status: 'pending',
        downloadUrl: `/api/transfer/download/${transferId}/${fileId}`,
        startTime: null,
        endTime: null,
      };
    });

    const totalBytes = sanitizedFiles.reduce((acc, f) => acc + f.size, 0);
    const resumedBytes = sanitizedFiles.reduce((acc, f) => acc + f.bytesReceived, 0);
    const resolvedDirection = direction || (stagedFlag ? 'pc_to_phone' : 'phone_to_pc');

    const transfer = {
      id: transferId,
      senderId,
      senderName: senderName || 'Peer Device',
      targetId,
      files: sanitizedFiles,
      totalBytes,
      bytesTransferred: resumedBytes,
      status: config.autoAccept ? 'accepted' : 'awaiting_approval',
      isStaged: stagedFlag,
      direction: resolvedDirection,
      senderType,
      createdAt: Date.now(),
      speed: 0,
      eta: 0,
      lastProgressUpdate: Date.now(),
      lastBytesTransferred: resumedBytes,
    };

    this.activeTransfers.set(transferId, transfer);

    // Broadcast transfer approval request to receiver before any file chunks are sent
    if (config.autoAccept) {
      sse.broadcast('TRANSFER_ACCEPTED', { transferId });
    } else {
      const requestPayload = {
        transferId,
        senderId,
        senderName: transfer.senderName,
        files: transfer.files,
        totalBytes: transfer.totalBytes,
        direction: resolvedDirection,
        isStaged: !!isStaged,
      };

      if (targetId) {
        sse.sendTo(targetId, 'TRANSFER_REQUEST', requestPayload);
      } else {
        // Exclude only the sender client so any other device (PC, Mac, Linux, Android, iOS) can receive
        sse.broadcastFiltered('TRANSFER_REQUEST', requestPayload, (id) => {
          return id !== senderId;
        });
      }
    }

    return transfer;
  }

  approveTransfer(transferId, accepted = true, peerName = 'Peer Device') {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return null;

    if (accepted) {
      transfer.status = 'accepted';
      sse.broadcast('TRANSFER_ACCEPTED', {
        transferId,
        peerName,
      });
    } else {
      transfer.status = 'rejected';
      sse.broadcast('TRANSFER_REJECTED', {
        transferId,
        declinedByName: peerName || 'Peer Device',
        files: transfer.files.map(f => f.name),
      });
      this.rememberCancelled(transferId);
      this.cleanupTransferTempFiles(transferId, transfer.files);
      this.activeTransfers.delete(transferId);
    }
    return transfer;
  }

  cancelTransfer(transferId, cancelledByName = 'Peer Device') {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return null;

    transfer.status = 'cancelled';
    this.rememberCancelled(transferId);

    // Broadcast cancellation to BOTH sender and receiver
    sse.broadcast('TRANSFER_CANCELLED', {
      transferId,
      cancelledByName: cancelledByName || 'Peer Device',
      files: transfer.files.map(f => f.name),
      timestamp: Date.now(),
    });

    this.cleanupTransferTempFiles(transferId, transfer.files);
    this.activeTransfers.delete(transferId);
    return transfer;
  }

  cleanupTransferTempFiles(transferId, files = []) {
    let indexChanged = false;
    for (const f of files) {
      const partPath = path.join(config.tempDir, `${transferId}_${f.id}.part`);
      const stagedPath = path.join(config.tempDir, `${transferId}_${f.id}.staged`);
      if (fs.existsSync(partPath)) {
        try { fs.unlinkSync(partPath); } catch (e) {}
      }
      if (fs.existsSync(stagedPath)) {
        try { fs.unlinkSync(stagedPath); } catch (e) {}
      }
      if (f.fingerprint && this.resumeIndex.delete(f.fingerprint)) {
        indexChanged = true;
      }
    }
    if (indexChanged) this.saveResumeIndex();
  }

  getTransfer(transferId) {
    return this.activeTransfers.get(transferId);
  }

  getUniqueDestinationPath(targetDir, originalName) {
    const ext = path.extname(originalName);
    const base = path.basename(originalName, ext);
    let destPath = path.join(targetDir, originalName);
    let counter = 1;

    while (fs.existsSync(destPath)) {
      destPath = path.join(targetDir, `${base} (${counter})${ext}`);
      counter++;
    }
    return destPath;
  }

  async handleChunk(req, res) {
    const sendChunkJson = (status, payload) => {
      if (res.headersSent) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      res.end(JSON.stringify(payload));
    };

    const transferId = req.headers['x-transfer-id'];
    const fileId = req.headers['x-file-id'];

    if (!isSafeId(transferId) || !isSafeId(fileId)) {
      return sendChunkJson(400, { success: false, error: 'Invalid transfer or file ID' });
    }

    if (this.cancelledTransferIds.has(transferId)) {
      req.resume();
      return sendChunkJson(410, { success: false, error: 'Transfer was cancelled or rejected' });
    }

    let rawFileName = 'file';
    if (req.headers['x-file-name']) {
      try {
        rawFileName = decodeURIComponent(req.headers['x-file-name']);
      } catch (e) {
        return sendChunkJson(400, { success: false, error: 'Malformed x-file-name header' });
      }
    }

    const fileName = sanitizeFilename(rawFileName);
    const fileSize = Math.max(0, parseInt(req.headers['x-file-size'] || '0', 10) || 0);
    const chunkIndex = parseInt(req.headers['x-chunk-index'] || '0', 10);
    const totalChunks = Math.max(1, parseInt(req.headers['x-total-chunks'] || '1', 10) || 1);
    const chunkOffset = parseInt(req.headers['x-chunk-offset'] || '0', 10);
    if (!Number.isInteger(chunkOffset) || chunkOffset < 0) {
      return sendChunkJson(400, { success: false, error: 'Invalid x-chunk-offset header' });
    }
    const isLast = req.headers['x-is-last'] === 'true' || chunkIndex === totalChunks - 1;

    let transfer = this.activeTransfers.get(transferId);
    if (!transfer) {
      const resolvedDirection = req.headers['x-is-staged'] === 'true' ? 'pc_to_phone' : 'phone_to_pc';
      transfer = {
        id: transferId,
        senderId: 'unknown',
        senderName: 'Direct Device',
        targetId: null,
        files: [{
          id: fileId,
          name: fileName,
          originalName: rawFileName,
          size: fileSize,
          type: 'application/octet-stream',
          bytesReceived: 0,
          status: 'pending',
          downloadUrl: `/api/transfer/download/${transferId}/${fileId}`,
          startTime: null,
          endTime: null,
        }],
        totalBytes: fileSize,
        bytesTransferred: 0,
        status: 'accepted',
        isStaged: req.headers['x-is-staged'] === 'true',
        direction: resolvedDirection,
        senderType: resolvedDirection === 'pc_to_phone' ? 'windows' : 'android',
        createdAt: Date.now(),
        speed: 0,
        eta: 0,
        lastProgressUpdate: Date.now(),
        lastBytesTransferred: 0,
      };
      this.activeTransfers.set(transferId, transfer);
    }

    let fileRecord = transfer.files.find(f => f.id === fileId);
    if (!fileRecord) {
      fileRecord = {
        id: fileId,
        name: fileName,
        originalName: rawFileName,
        size: fileSize,
        bytesReceived: 0,
        status: 'active',
        startTime: Date.now(),
      };
      transfer.files.push(fileRecord);
    }

    if (fileRecord.status === 'pending') {
      fileRecord.status = 'active';
      fileRecord.startTime = Date.now();
    }

    const partPath = path.join(config.tempDir, `${transferId}_${fileId}.part`);
    const resolvedTempDir = path.resolve(config.tempDir);
    if (!path.resolve(partPath).startsWith(resolvedTempDir + path.sep)) {
      return sendChunkJson(400, { success: false, error: 'Invalid temp file path' });
    }

    try {
      // Ensure part file exists before opening with r+
      if (chunkOffset === 0 || !fs.existsSync(partPath)) {
        if (!fs.existsSync(config.tempDir)) {
          fs.mkdirSync(config.tempDir, { recursive: true });
        }
        fs.writeFileSync(partPath, Buffer.alloc(0));
      }

      await new Promise((resolve, reject) => {
        const writeStream = fs.createWriteStream(partPath, { flags: 'r+', start: chunkOffset });
        let chunkBytes = 0;
        let settled = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          reject(err);
        };

        req.on('data', chunk => {
          chunkBytes += chunk.length;
        });

        req.on('aborted', () => fail(new Error('Upload aborted by client')));
        req.on('error', fail);
        writeStream.on('error', fail);

        writeStream.on('finish', () => {
          if (settled) return;
          settled = true;
          fileRecord.bytesReceived = Math.max(fileRecord.bytesReceived, chunkOffset + chunkBytes);
          resolve();
        });

        req.pipe(writeStream);
      });

      // Re-check cancellation in case transfer was cancelled while this chunk was streaming
      if (this.cancelledTransferIds.has(transferId) || !this.activeTransfers.has(transferId)) {
        try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (e) {}
        if (fileRecord.fingerprint) this.removeResumeEntry(fileRecord.fingerprint);
        return sendChunkJson(410, { success: false, error: 'Transfer was cancelled or rejected' });
      }

      // Persist verified chunk progress for resume if connection drops before completion
      if (fileRecord.fingerprint && !isLast && fileRecord.bytesReceived < fileRecord.size) {
        this.resumeIndex.set(fileRecord.fingerprint, {
          transferId,
          fileId,
          partPath,
          fileName: fileRecord.name,
          fileSize: fileRecord.size,
          lastModified: fileRecord.lastModified || 0,
          isStaged: transfer.isStaged || req.headers['x-is-staged'] === 'true',
          bytesReceived: fileRecord.bytesReceived,
          updatedAt: Date.now(),
        });
        this.saveResumeIndex();
      }

      // Update transfer progress
      const now = Date.now();
      const timeDelta = (now - transfer.lastProgressUpdate) / 1000;

      transfer.bytesTransferred = transfer.files.reduce((acc, f) => acc + f.bytesReceived, 0);

      const isStagedTransfer = transfer.isStaged || req.headers['x-is-staged'] === 'true';

      // Only broadcast progress from handleChunk for direct transfers (Phone -> PC).
      // For staged transfers (PC -> Phone), progress is broadcast exclusively by /api/transfer/download
      // to reflect actual Wi-Fi delivery to the mobile phone without competing duplicate events.
      if (!isStagedTransfer && (timeDelta >= 0.2 || isLast)) {
        const bytesDelta = transfer.bytesTransferred - transfer.lastBytesTransferred;
        if (timeDelta > 0) {
          const instantSpeed = bytesDelta / timeDelta;
          transfer.speed = transfer.speed === 0 ? instantSpeed : transfer.speed * 0.7 + instantSpeed * 0.3;
        }

        const bytesRemaining = Math.max(0, transfer.totalBytes - transfer.bytesTransferred);
        transfer.eta = transfer.speed > 0 ? Math.round(bytesRemaining / transfer.speed) : 0;

        transfer.lastProgressUpdate = now;
        transfer.lastBytesTransferred = transfer.bytesTransferred;

        sse.broadcast('TRANSFER_PROGRESS', {
          transferId,
          fileId,
          fileName: fileRecord.name,
          bytesReceived: fileRecord.bytesReceived,
          fileSize: fileRecord.size,
          bytesTransferred: transfer.bytesTransferred,
          totalBytes: transfer.totalBytes,
          bytesRemaining,
          speed: Math.round(transfer.speed),
          eta: transfer.eta,
          chunkIndex,
          totalChunks,
        });
      }

      // Check for file completion
      if (isLast || fileRecord.bytesReceived >= fileRecord.size) {
        fileRecord.endTime = Date.now();
        // Trim any extra bytes left behind by a previously aborted partial chunk write
        if (fileRecord.size > 0 && fs.existsSync(partPath)) {
          try {
            if (fs.statSync(partPath).size > fileRecord.size) {
              fs.truncateSync(partPath, fileRecord.size);
            }
          } catch (e) {}
        }
        // Clear persistent resume entry now that the file is complete
        if (fileRecord.fingerprint) {
          this.removeResumeEntry(fileRecord.fingerprint);
        }

        if (isStagedTransfer) {
          fileRecord.status = 'staged';
          // File was uploaded from PC to local staging area for Phone to download!
          // Rename part file to .staged in temp dir
          const stagedPath = path.join(config.tempDir, `${transferId}_${fileId}.staged`);
          try {
            if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath);
            fs.renameSync(partPath, stagedPath);
          } catch (renameErr) {
            fs.copyFileSync(partPath, stagedPath);
            fs.unlinkSync(partPath);
          }

          fileRecord.downloadUrl = `/api/transfer/download/${transferId}/${fileId}`;

          // Staging complete for this file: emit FILE_READY_FOR_DOWNLOAD to the receiver (mobile phone)
          const readyPayload = {
            transferId,
            fileId,
            fileName: fileRecord.name,
            fileSize: fileRecord.size,
            downloadUrl: `/api/transfer/download/${transferId}/${fileId}`,
            direction: 'pc_to_phone',
          };

          if (transfer.targetId) {
            sse.sendTo(transfer.targetId, 'FILE_READY_FOR_DOWNLOAD', readyPayload);
          } else {
            // Exclude only the sender client so any other device can download the staged file
            sse.broadcastFiltered('FILE_READY_FOR_DOWNLOAD', readyPayload, (id) => {
              return id !== transfer.senderId;
            });
          }
        } else {
          fileRecord.status = 'completed';
          // Standard upload from Mobile Phone to PC! Destination is PC Downloads.
          if (!fs.existsSync(config.downloadsDir)) {
            fs.mkdirSync(config.downloadsDir, { recursive: true });
          }

          const destPath = this.getUniqueDestinationPath(config.downloadsDir, fileRecord.name);

          // Rename part file to final path in PC Downloads
          try {
            fs.renameSync(partPath, destPath);
          } catch (renameErr) {
            fs.copyFileSync(partPath, destPath);
            fs.unlinkSync(partPath);
          }

          const duration = Math.max(0.1, (fileRecord.endTime - fileRecord.startTime) / 1000);
          const avgSpeed = Math.round(fileRecord.size / duration);

          this.addHistory({
            type: 'received',
            name: path.basename(destPath),
            size: fileRecord.size,
            savedPath: destPath,
            sender: transfer.senderName,
            duration,
            avgSpeed,
          });

          sse.broadcast('TRANSFER_COMPLETE', {
            transferId,
            fileId,
            fileName: path.basename(destPath),
            savedPath: destPath,
            size: fileRecord.size,
            avgSpeed,
            duration,
          });
        }

        const allDone = transfer.files.every(f => f.status === 'completed');
        if (allDone && !isStagedTransfer) {
          transfer.status = 'completed';
          sse.broadcast('ALL_TRANSFERS_COMPLETE', { transferId });
        }
      }

      sendChunkJson(200, {
        success: true,
        bytesReceived: fileRecord.bytesReceived,
        isComplete: fileRecord.status === 'completed' || fileRecord.status === 'staged',
      });
    } catch (err) {
      console.error('Error handling chunk:', err);
      fileRecord.status = 'error';
      sse.broadcast('TRANSFER_ERROR', { transferId, fileId, error: err.message });
      sendChunkJson(500, { success: false, error: err.message });
    }
  }

  getFileStatus(transferId, fileId) {
    if (!isSafeId(transferId) || !isSafeId(fileId)) return null;
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return null;
    const file = transfer.files.find(f => f.id === fileId);
    if (!file) return null;

    const partPath = path.join(config.tempDir, `${transferId}_${fileId}.part`);
    let partSize = 0;
    if (fs.existsSync(partPath)) {
      try {
        partSize = fs.statSync(partPath).size;
      } catch (e) {}
    }

    // Report only verified completed bytes so resume never skips a partially written failed chunk
    const verifiedBytes = file.bytesReceived > 0 ? Math.min(file.bytesReceived, partSize) : 0;

    return {
      transferId,
      fileId,
      fileName: file.name,
      totalSize: file.size,
      bytesReceived: verifiedBytes,
      status: file.status,
    };
  }

  stageFileForDownload(filePath) {
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) return null;
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return null;
    const id = crypto.randomUUID();
    const record = {
      id,
      path: filePath,
      name: path.basename(filePath),
      size: stats.size,
      createdAt: Date.now(),
    };
    this.stagedFiles.set(id, record);
    return record;
  }

  stageUploadedBuffer(buffer, originalName) {
    const safeName = sanitizeFilename(originalName);
    const id = crypto.randomUUID();
    const stagedPath = path.join(config.tempDir, `staged_${id}_${safeName}`);
    fs.writeFileSync(stagedPath, buffer);

    const record = {
      id,
      path: stagedPath,
      name: safeName,
      size: buffer.length,
      createdAt: Date.now(),
    };
    this.stagedFiles.set(id, record);
    return record;
  }

  getStagedFile(id) {
    return this.stagedFiles.get(id);
  }

  listStagedFiles() {
    return Array.from(this.stagedFiles.values());
  }

  clearStagedFile(id) {
    const item = this.stagedFiles.get(id);
    if (item && item.path && item.path.includes('staged_') && fs.existsSync(item.path)) {
      try { fs.unlinkSync(item.path); } catch (e) {}
    }
    this.stagedFiles.delete(id);
  }
}

const transferManager = new TransferManager();
module.exports = transferManager;
