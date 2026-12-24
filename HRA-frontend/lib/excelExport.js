import { NextResponse } from "next/server";
import ExcelJS from "exceljs";

export function formatDdMmYyyy(dateVal, fallback = "—") {
  if (dateVal === null || dateVal === undefined || dateVal === "" || dateVal === "—") {
    return fallback;
  }
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(d.getTime())) return fallback;
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export function createStyledExcelWorkbook({
  creator,
  sheetName,
  columns,
  views,
  fontSize,
  headerAlignment,
  headerHeight,
}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = creator;
  workbook.created = new Date();

  const sheet = views
    ? workbook.addWorksheet(sheetName, { views })
    : workbook.addWorksheet(sheetName);

  if (columns) {
    sheet.columns = columns;
  }

  const headerRow = sheet.getRow(1);
  headerRow.font = fontSize
    ? { bold: true, color: { argb: "FFFFFFFF" }, size: fontSize }
    : { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF12306B" },
  };
  if (headerAlignment) headerRow.alignment = headerAlignment;
  if (headerHeight) headerRow.height = headerHeight;

  return { workbook, sheet };
}

export async function excelDownloadResponse(workbook, fileName) {
  const buffer = await workbook.xlsx.writeBuffer();
  return new NextResponse(buffer, {
    status: 200,
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${fileName}"`,
    },
  });
}
