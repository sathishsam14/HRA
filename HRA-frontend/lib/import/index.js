// lib/import/index.js
// Current Race (BWM) Excel ingestion engine for HRA.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import ExcelJS from "exceljs";
import unzipper from "unzipper";
import db from "../db.js";
import { raceType, rateMeeting } from "../rate.js";
import { matchHeaderKey } from "./aliases.js";
import {
  BSM_POSITIONAL_KEYS,
  BWM_POSITIONAL_KEYS,
} from "./columns.js";
import { saveRaceExtras, getEntryKey } from "../rating/raceExtras.js";
import { safeWriteAuditLog, sanitizeAuditErrorMessage, AUDIT_ACTIONS } from "../auditLog.js";

async function upsertUploadedFile(client, { name, size, hash, fileType, status = "PROCESSED", uploadedBy = null }) {
  return client.uploadedFile.upsert({
    where: {
      name_size_hash: { name, size, hash },
    },
    update: {
      fileType,
      status,
      errorText: null,
      uploadedBy: typeof uploadedBy === "number" ? uploadedBy : null,
      uploadedAt: new Date(),
    },
    create: {
      name,
      size,
      hash,
      fileType,
      status,
      uploadedBy: typeof uploadedBy === "number" ? uploadedBy : null,
    },
  });
}

// ─── Value Sanitization & Parsing ─────────────────────────────────────────────

function cleanString(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "object" && val.text) val = val.text;
  const s = String(val).trim();
  if (s === "" || s.toUpperCase() === "WDR" || s === "-999" || s === "*" || s === "*-*") {
    return null;
  }
  return s;
}

function cleanInt(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") {
    if (val === -999 || isNaN(val)) return null;
    return Math.round(val);
  }
  const s = String(val).trim();
  if (s === "" || s.toUpperCase() === "WDR" || s === "-999" || s === "*" || s === "*-*") {
    return null;
  }
  const parsed = parseInt(s, 10);
  return isNaN(parsed) ? null : parsed;
}

function cleanFloat(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") {
    if (val === -999 || isNaN(val)) return null;
    return val;
  }
  const s = String(val).trim();
  if (s === "" || s.toUpperCase() === "WDR" || s === "-999" || s === "*" || s === "*-*") {
    return null;
  }
  if (s.includes("/")) {
    const parts = s.split("/");
    const num = parseFloat(parts[0]);
    return isNaN(num) ? null : num;
  }
  const parsed = parseFloat(s);
  return isNaN(parsed) ? null : parsed;
}

function parseRaceDate(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return new Date(Date.UTC(val.getUTCFullYear(), val.getUTCMonth(), val.getUTCDate()));
  }
  if (typeof val === "number") {
    const excelEpoch = new Date(Date.UTC(1899, 11, 30));
    const ms = val * 86400000;
    const d = new Date(excelEpoch.getTime() + ms);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }
  const str = String(val).trim();
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10) - 1;
    const year = parseInt(dmyMatch[3], 10);
    return new Date(Date.UTC(year, month, day));
  }
  const ymdMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10) - 1;
    const day = parseInt(ymdMatch[3], 10);
    return new Date(Date.UTC(year, month, day));
  }
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
  }
  return null;
}

// ─── Horse ID Sequence Generator ──────────────────────────────────────────────

async function getMaxHorseNumber(tx) {
  const lastHorse = await tx.horse.findFirst({
    where: { horseId: { startsWith: "HRS-" } },
    orderBy: { horseId: "desc" },
    select: { horseId: true },
  });
  if (!lastHorse?.horseId) return 0;
  const match = lastHorse.horseId.match(/HRS-(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function formatHorseId(num) {
  return `HRS-${String(num).padStart(6, "0")}`;
}

// ─── Fast Streaming Shared Strings Extractor ──────────────────────────────────

async function extractSharedStrings(buffer) {
  try {
    const directory = await unzipper.Open.buffer(buffer);
    const file = directory.files.find((d) => d.path === "xl/sharedStrings.xml");
    if (!file) return [];
    const content = (await file.buffer()).toString("utf8");
    const strings = [];
    const re = /<si>(.*?)<\/si>/gs;
    let m;
    while ((m = re.exec(content)) !== null) {
      const tMatches = m[1].matchAll(/<t[^>]*>(.*?)<\/t>/gs);
      let s = "";
      for (const tm of tMatches) s += tm[1];
      strings.push(
        s
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
      );
    }
    return strings;
  } catch {
    return [];
  }
}

// ─── Fast Workbook Sheets Metadata Extractor ──────────────────────────────────

async function extractWorkbookSheets(buffer) {
  try {
    const directory = await unzipper.Open.buffer(buffer);
    const file = directory.files.find((d) => d.path === "xl/workbook.xml");
    if (!file) return [];
    const content = (await file.buffer()).toString("utf8");
    const sheetMatches = [...content.matchAll(/<sheet\s+([^>]*)\/?>/gi)];
    return sheetMatches.map((m, idx) => {
      const attrs = m[1];
      const nameMatch = attrs.match(/name="([^"]*)"/i);
      const sheetIdMatch = attrs.match(/sheetId="([^"]*)"/i);
      const rIdMatch = attrs.match(/r:id="([^"]*)"/i);
      let name = nameMatch ? nameMatch[1] : `Sheet${idx + 1}`;
      name = name
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
      return {
        position: idx,
        name,
        sheetId: sheetIdMatch ? sheetIdMatch[1] : String(idx + 1),
        rId: rIdMatch ? rIdMatch[1] : "",
      };
    });
  } catch {
    return [];
  }
}

// ─── Header Selection Helpers ────────────────────────────────────────────────

function detectHeaderMapFromRow(cellValues, fileType) {
  const detected = {};
  let matchedCount = 0;
  const nonEmptyCols = [];

  for (const [colStr, val] of Object.entries(cellValues)) {
    const colNumber = parseInt(colStr, 10);
    if (val !== null && val !== undefined && String(val).trim() !== "") {
      nonEmptyCols.push(colNumber);
    }
    const key = matchHeaderKey(val);
    if (key) {
      detected[colNumber] = key;
      matchedCount++;
    }
  }

  nonEmptyCols.sort((a, b) => a - b);

  // Positional mapping support for standard 21-col BWM (Current Race) and 22-col BSM (Master)
  if (nonEmptyCols.length === BSM_POSITIONAL_KEYS.length) {
    if (fileType !== "RACE" || matchedCount >= 2 || nonEmptyCols[0] === 1) {
      nonEmptyCols.forEach((colNumber, idx) => {
        if (!detected[colNumber]) {
          detected[colNumber] = BSM_POSITIONAL_KEYS[idx];
        }
      });
      return detected;
    }
  } else if (nonEmptyCols.length === BWM_POSITIONAL_KEYS.length) {
    if (fileType === "RACE" || matchedCount >= 2) {
      nonEmptyCols.forEach((colNumber, idx) => {
        if (!detected[colNumber]) {
          detected[colNumber] = BWM_POSITIONAL_KEYS[idx];
        }
      });
      return detected;
    }
  }

  return matchedCount >= 2 ? detected : null;
}

function buildRowFromCells(cellValues, headerMap, rowNumber) {
  let hasData = false;
  const rowData = {};
  const rawData = {};
  for (const [colStr, val] of Object.entries(cellValues)) {
    const colNumber = parseInt(colStr, 10);
    const key = headerMap[colNumber];
    if (val !== null && val !== undefined && String(val).trim() !== "") {
      hasData = true;
    }
    if (key) {
      rowData[key] = val;
      rawData[key] = val;
    }
  }
  return hasData ? { rowNumber, data: rowData, raw: rawData } : null;
}

// ─── Streaming Excel Rows Parser (.xlsx, .xls) ────────────────────────────────
// Reads only worksheet index 0, matching btc_rating_model.load_bsm/load_bwm.

async function parseExcelRows(buffer, fileType = "RACE", fileName = "") {
  const sharedStrings = await extractSharedStrings(buffer);
  const sheets = await extractWorkbookSheets(buffer);
  const targetSheet = sheets[0] || null;
  const targetSheetName = targetSheet ? targetSheet.name : null;
  const targetSheetId = targetSheet ? targetSheet.sheetId : null;
  const sheetsSkipped = sheets.filter((s) => s !== targetSheet).map((s) => s.name);
  if (sheetsSkipped.length > 0) {
    console.warn(`[PARSER:EXCEL] Workbook${fileName ? ` "${fileName}"` : ""} has ${sheets.length} sheets; reading index 0 ("${targetSheet?.name || "Sheet1"}") and ignoring: ${sheetsSkipped.join(", ")}.`);
  }

  const tmpPath = path.join(os.tmpdir(), `hra_stream_${Date.now()}_${Math.random().toString(36).slice(2)}.xlsx`);
  fs.writeFileSync(tmpPath, buffer);

  let headerRowIndex = -1;
  let headerMap = {};
  const rows = [];
  let sheetNameUsed = targetSheetName || "Sheet1";
  let streamingSucceeded = false;

  try {
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(tmpPath, {
      sharedStrings: "ignore",
      worksheets: "emit",
    });
    reader.model = { sheets: [] };

    for await (const worksheet of reader) {
      const isTargetSheet = targetSheet
        ? String(worksheet.id) === String(targetSheetId)
        : true;

      if (!isTargetSheet) {
        continue;
      }

      sheetNameUsed = worksheet.name || targetSheetName || "Sheet1";

      for await (const row of worksheet) {
        const rowNumber = row.number;
        if (headerRowIndex !== -1 && rowNumber <= headerRowIndex) continue;

        const cellValues = {};
        row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          let val = cell.value;
          if (val && typeof val === "object") {
            if ("sharedString" in val && sharedStrings[val.sharedString] !== undefined) {
              val = sharedStrings[val.sharedString];
            } else if (val.result !== undefined) {
              val = val.result;
            } else if (val.text !== undefined) {
              val = val.text;
            }
          }
          cellValues[colNumber] = val;
        });

        if (headerRowIndex === -1) {
          if (rowNumber > 10) continue;
          const detected = detectHeaderMapFromRow(cellValues, fileType);
          if (detected) {
            headerRowIndex = rowNumber;
            headerMap = detected;
          }
          continue;
        }

        const builtRow = buildRowFromCells(cellValues, headerMap, rowNumber);
        if (builtRow) rows.push(builtRow);
      }

      streamingSucceeded = true;
      break;
    }
  } catch (streamErr) {
    console.warn(`[PARSER:EXCEL] Streaming reader error (${streamErr.message}), falling back to in-memory workbook reader...`);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }

  // ── Fallback Reader (when streaming fails) ──
  if (!streamingSucceeded) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    if (!wb.worksheets || wb.worksheets.length === 0) {
      throw new Error("Validation failed: Workbook contains no worksheets.");
    }

    const worksheet = wb.worksheets[0];
    sheetNameUsed = worksheet.name;
    const fallbackSkipped = wb.worksheets.slice(1).map((w) => w.name);
    sheetsSkipped.length = 0;
    sheetsSkipped.push(...fallbackSkipped);
    if (fallbackSkipped.length > 0 && sheets.length === 0) {
      console.warn(`[PARSER:EXCEL] Workbook${fileName ? ` "${fileName}"` : ""} has ${wb.worksheets.length} sheets; reading index 0 ("${worksheet.name}") and ignoring: ${fallbackSkipped.join(", ")}.`);
    }

    headerRowIndex = -1;
    headerMap = {};
    rows.length = 0;

    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (headerRowIndex !== -1 && rowNumber <= headerRowIndex) return;

      const cellValues = {};
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        let val = cell.value;
        if (val && typeof val === "object") {
          if (val.result !== undefined) val = val.result;
          else if (val.text !== undefined) val = val.text;
        }
        cellValues[colNumber] = val;
      });

      if (headerRowIndex === -1) {
        if (rowNumber > 10) return;
        const detected = detectHeaderMapFromRow(cellValues, fileType);
        if (detected) {
          headerRowIndex = rowNumber;
          headerMap = detected;
        }
        return;
      }

      const builtRow = buildRowFromCells(cellValues, headerMap, rowNumber);
      if (builtRow) rows.push(builtRow);
    });
  }

  // 2. Log the sheet name used, the sheets skipped, and the number of data rows read
  const skippedDesc = sheetsSkipped.length > 0 ? sheetsSkipped.join(", ") : "none";
  console.log(`📋 [PARSER:EXCEL] Sheet used: "${sheetNameUsed}". Sheets skipped: [${skippedDesc}]. Data rows read: ${rows.length}.`);

  // 3. If the first sheet has no data rows, fail with a clear message instead of reading another sheet
  if (rows.length === 0) {
    throw new Error(`Validation failed: The first sheet "${sheetNameUsed}" contains no data rows.`);
  }

  return {
    headers: Object.values(headerMap),
    rows,
    sheetName: sheetNameUsed,
    skippedSheets: sheetsSkipped,
  };
}

function checkFileFormatMatchesType(fileType, parsed) {
  const headers = parsed.headers || [];

  if (fileType === "RACE") {
    if (headers.includes("changeRating")) {
      return { matches: false, detectedType: "HISTORY" };
    }
    const hasCoreBwmCols =
      headers.includes("venue") &&
      headers.includes("raceDate") &&
      headers.includes("raceCategory") &&
      headers.includes("horseName");
    if (!hasCoreBwmCols && headers.length < BWM_POSITIONAL_KEYS.length) {
      return { matches: false, detectedType: "UNKNOWN" };
    }
    return { matches: true };
  }

  return { matches: true };
}

export async function importFile({ fileName, buffer, fileType = "RACE", uploadedBy, source = "UPLOAD" }) {
  const t0 = Date.now();

  if (fileType !== "RACE") {
    return {
      success: false,
      savedRows: 0,
      rejectedRows: 0,
      errors: [{ row: 0, column: "FileType", reason: `Unsupported file type: ${fileType}` }],
      unmatched: [],
      message: `Unsupported file type: ${fileType}. Only RACE imports are supported in PostgreSQL.`,
    };
  }

  if (!buffer || buffer.length === 0) {
    return {
      success: false,
      savedRows: 0,
      rejectedRows: 0,
      errors: [{ row: 0, column: "File", reason: "Uploaded file is empty" }],
      unmatched: [],
      message: "Validation failed: File is empty.",
    };
  }

  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const size = buffer.length;

  const lowerName = fileName.toLowerCase();
  let parsedResult = { headers: [], rows: [] };

  try {
    if (lowerName.endsWith(".docx") || lowerName.endsWith(".doc") || lowerName.endsWith(".pdf")) {
      throw new Error("PDF and Word files are not supported for RACE imports.");
    }
    parsedResult = await parseExcelRows(buffer, fileType, fileName);
  } catch (parseErr) {
    const safeErr = sanitizeAuditErrorMessage(parseErr);
    await safeWriteAuditLog({
      userId: typeof uploadedBy === "number" ? uploadedBy : null,
      action: AUDIT_ACTIONS.ERROR,
      entity: "Import",
      entityId: fileName,
      reason: safeErr,
      after: {
        scope: "Storage/ingestion failure",
        fileName,
        fileType,
        source,
        message: safeErr,
      },
    });
    return {
      success: false,
      savedRows: 0,
      rejectedRows: 0,
      errors: [{ row: 0, column: "File", reason: parseErr.message }],
      unmatched: [],
      message: parseErr.message,
    };
  }

  const formatCheck = checkFileFormatMatchesType(fileType, parsedResult);
  if (!formatCheck.matches) {
    return {
      success: false,
      savedRows: 0,
      rejectedRows: 0,
      errors: [
        {
          row: 1,
          column: "Header",
          reason: `File columns do not match expected format for ${fileType}. It appears to be a ${formatCheck.detectedType} file.`,
        },
      ],
      unmatched: [],
      message: `Validation failed: File looks like ${formatCheck.detectedType}, not ${fileType}.`,
    };
  }

  const { rows } = parsedResult;

  if (rows.length === 0) {
    const detail = parsedResult.sheetName
      ? `The first sheet "${parsedResult.sheetName}" contains no data rows.`
      : "File contains no data rows.";
    return {
      success: false,
      savedRows: 0,
      rejectedRows: 0,
      errors: [{ row: 0, column: "File", reason: detail }],
      unmatched: [],
      message: `Validation failed: ${detail}`,
    };
  }

  const errors = [];
  const processedRows = [];

  for (const item of rows) {
    const { rowNumber, data, raw } = item;
    const rowErrors = [];

    const venue = cleanString(data.venue);
    if (!venue) {
      rowErrors.push({ row: rowNumber, column: "Venue", reason: "Venue is mandatory" });
    }

    const raceDate = parseRaceDate(data.raceDate);
    if (!raceDate) {
      rowErrors.push({ row: rowNumber, column: "Race Date", reason: "Valid Race Date is mandatory (dd/mm/yyyy)" });
    }

    const raceCategory = cleanString(data.raceCategory);
    if (!raceCategory) {
      rowErrors.push({ row: rowNumber, column: "Race Category", reason: "Race Category is mandatory" });
    }

    const raceNo = cleanInt(data.raceNo);
    if (!raceNo || raceNo <= 0) {
      rowErrors.push({ row: rowNumber, column: "Race No", reason: "Race No is mandatory and must be a positive integer" });
    }

    const distance = cleanInt(data.distance);
    if (!distance || distance <= 0) {
      rowErrors.push({ row: rowNumber, column: "Distance", reason: "Distance is mandatory and must be a positive integer" });
    }

    const horseName = cleanString(data.horseName);
    if (!horseName) {
      rowErrors.push({ row: rowNumber, column: "Horse Name", reason: "Horse Name is mandatory" });
    }

    const placing = cleanInt(data.placing);
    const currentRating = cleanInt(data.currentRating);
    const previousRuns = cleanInt(data.previousRuns) || 0;

    processedRows.push({
      rowNumber,
      venue,
      raceDate,
      raceDateText: String(raw.raceDate || ""),
      season: cleanString(data.season),
      raceCategory,
      raceNo,
      cardNo: cleanInt(data.cardNo),
      distance,
      currentRating,
      previousRuns,
      horseName,
      horseWeight: cleanFloat(data.horseWeight),
      shoes: cleanString(data.shoes),
      startGate: cleanInt(data.startGate),
      weightDeclare: cleanFloat(data.weightDeclare),
      jockey: cleanString(data.jockey),
      weightCarried: cleanFloat(data.weightCarried),
      placing,
      timing: cleanString(data.timing),
      verdict: cleanString(data.verdict),
      trainer: cleanString(data.trainer),
      penetrometer: cleanFloat(data.penetrometer),
      railing: cleanString(data.railing),
      changeRating: cleanInt(data.changeRating),
    });

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
    }
  }

  if (errors.length > 0) {
    return {
      success: false,
      savedRows: 0,
      rejectedRows: rows.length,
      errors,
      unmatched: [],
      message: `Validation failed: ${errors.length} error(s) found across ${rows.length} rows. No data was saved.`,
    };
  }

  const unmatched = [];
  let savedRowsCount = 0;
  let createdUploadedFile = null;

  await db.$transaction(
    async (tx) => {
      createdUploadedFile = await upsertUploadedFile(tx, {
        name: fileName,
        size,
        hash,
        fileType,
        status: "PROCESSED",
        uploadedBy,
      });

      const horseNames = Array.from(new Set(processedRows.map((r) => r.horseName.trim()).filter(Boolean)));
      const existingHorses = await tx.horse.findMany({
        where: {
          name: { in: horseNames, mode: "insensitive" },
        },
        select: { id: true, name: true, currentRating: true },
      });

      const horseMap = new Map();
      for (const h of existingHorses) {
        horseMap.set(h.name.trim().toLowerCase(), h);
      }

      const missingNames = horseNames.filter((n) => !horseMap.has(n.toLowerCase()));
      if (missingNames.length > 0) {
        let nextHorseNum = await getMaxHorseNumber(tx);
        const newHorsesData = missingNames.map((name) => {
          nextHorseNum++;
          return {
            horseId: formatHorseId(nextHorseNum),
            name,
            active: true,
          };
        });

        for (let i = 0; i < newHorsesData.length; i += 1000) {
          await tx.horse.createMany({
            data: newHorsesData.slice(i, i + 1000),
            skipDuplicates: true,
          });
        }

        const createdHorses = await tx.horse.findMany({
          where: {
            name: { in: missingNames, mode: "insensitive" },
          },
          select: { id: true, name: true, currentRating: true },
        });
        for (const h of createdHorses) {
          horseMap.set(h.name.trim().toLowerCase(), h);
        }
      }

      const raceGroupMap = new Map();
      for (const row of processedRows) {
        const key = `${row.venue}|${row.raceDate.toISOString().slice(0, 10)}|${row.raceNo}`;
        if (!raceGroupMap.has(key)) {
          raceGroupMap.set(key, {
            venue: row.venue,
            raceDate: row.raceDate,
            season: row.season || null,
            category: row.raceCategory,
            raceNo: row.raceNo,
            cardNo: row.cardNo || null,
            distance: row.distance,
            raceType: raceType(row.raceCategory),
            status: "OPEN",
          });
        }
      }

      const racesToCreate = Array.from(raceGroupMap.values());
      for (let i = 0; i < racesToCreate.length; i += 1000) {
        await tx.race.createMany({
          data: racesToCreate.slice(i, i + 1000),
          skipDuplicates: true,
        });
      }

      const distinctVenues = Array.from(new Set(racesToCreate.map((r) => r.venue)));
      const distinctDates = Array.from(new Set(racesToCreate.map((r) => r.raceDate)));
      const fetchedRaces = await tx.race.findMany({
        where: {
          venue: { in: distinctVenues },
          raceDate: { in: distinctDates },
        },
        select: { id: true, venue: true, raceDate: true, raceNo: true, category: true, distance: true, raceType: true },
      });

      const raceIdMap = new Map();
      for (const r of fetchedRaces) {
        const key = `${r.venue}|${r.raceDate.toISOString().slice(0, 10)}|${r.raceNo}`;
        raceIdMap.set(key, r);
      }

      // Re-importing a current-race file resets matching races to OPEN so updated declarations overwrite cleanly
      const targetRaceIds = fetchedRaces.map((r) => r.id);
      if (targetRaceIds.length > 0) {
        await tx.race.updateMany({
          where: { id: { in: targetRaceIds } },
          data: { status: "OPEN" },
        });

        const oldEntries = await tx.raceEntry.findMany({
          where: { raceId: { in: targetRaceIds } },
          select: { id: true },
        });
        const oldEntryIds = oldEntries.map((e) => e.id);
        if (oldEntryIds.length > 0) {
          await tx.decision.deleteMany({ where: { entryId: { in: oldEntryIds } } });
          await tx.rating.deleteMany({ where: { entryId: { in: oldEntryIds } } });
          await tx.raceEntry.deleteMany({ where: { id: { in: oldEntryIds } } });
        }
      }

      const raceEntriesToCreate = [];
      const seenEntries = new Set();
      for (const row of processedRows) {
        const raceKey = `${row.venue}|${row.raceDate.toISOString().slice(0, 10)}|${row.raceNo}`;
        const race = raceIdMap.get(raceKey);
        const horse = horseMap.get(row.horseName.trim().toLowerCase());
        if (!race || !horse) continue;

        const rhKey = `${race.id}|${horse.id}`;
        if (seenEntries.has(rhKey)) continue;
        seenEntries.add(rhKey);

        raceEntriesToCreate.push({
          raceId: race.id,
          horseId: horse.id,
          horseWeight: row.horseWeight,
          shoes: row.shoes,
          startGate: row.startGate,
          weightDeclare: row.weightDeclare,
          weightCarried: row.weightCarried,
          jockey: row.jockey,
          placing: row.placing,
          timing: row.timing,
          verdict: row.verdict,
          trainer: row.trainer,
          penetrometer: row.penetrometer,
          railing: row.railing,
        });
      }

      for (let i = 0; i < raceEntriesToCreate.length; i += 1000) {
        await tx.raceEntry.createMany({
          data: raceEntriesToCreate.slice(i, i + 1000),
          skipDuplicates: true,
        });
      }

      // Store per-entry current-race values in RACE_EXTRAS without mutating Horse.currentRating
      const extrasMap = {};
      for (const row of processedRows) {
        const key = getEntryKey(row.raceDate, row.raceNo, row.horseName);
        extrasMap[key] = {
          currat: row.currentRating,
          cardno: row.cardNo ?? null,
          weighthd: row.weightDeclare,
          weightcd: row.weightCarried,
          timing: row.timing,
          placing: row.placing,
          horseName: row.horseName,
          raceDate: row.raceDateText || row.raceDate,
          raceNo: row.raceNo,
        };
      }
      await saveRaceExtras(createdUploadedFile.id, extrasMap, tx);

      savedRowsCount = processedRows.length;
    },
    { maxWait: 600000, timeout: 600000 }
  );

  await safeWriteAuditLog({
    userId: typeof uploadedBy === "number" ? uploadedBy : null,
    action: AUDIT_ACTIONS.FILE_IMPORT,
    entity: fileType,
    entityId: fileName,
    reason: `Imported ${fileType} file (${savedRowsCount} row(s))`,
    after: {
      fileName,
      fileType,
      savedRows: savedRowsCount,
      fileId: createdUploadedFile?.id ?? null,
      source,
    },
  });

  try {
    await rateMeeting(null, uploadedBy);
  } catch (err) {
    console.warn(`Could not auto-rate open races after ${fileType} import:`, err.message);
  }

  return {
    success: true,
    savedRows: savedRowsCount,
    rejectedRows: 0,
    errors: [],
    unmatched,
    fileId: createdUploadedFile?.id,
    message: `File "${fileName}" successfully processed: ${savedRowsCount} row(s) saved.`,
  };
}
