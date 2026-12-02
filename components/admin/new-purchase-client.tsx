"use client";

import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Supplier, Product, ProductVariant } from "@/lib/types/database";
import { createPurchaseEntryAction, createSupplierAction } from "@/lib/actions/purchases";
import { parseSupplierInvoiceAction, applyMarginPriceUpdatesAction, ParsedInvoiceResult } from "@/lib/actions/ai-document";
import { formatCurrency } from "@/lib/utils";
import {
  ArrowLeft,
  Truck,
  Plus,
  Trash2,
  AlertCircle,
  Loader2,
  Package,
  Sparkles,
  FileText,
  Upload,
  CheckCircle2,
  Scan,
  AlertTriangle,
  TrendingUp,
} from "lucide-react";

interface VariantOption extends ProductVariant {
  product: Product;
}

interface NewPurchaseClientProps {
  suppliers: Supplier[];
  variants: VariantOption[];
}

export function NewPurchaseClient({ suppliers, variants }: NewPurchaseClientProps) {
  const router = useRouter();

  const [supplierList, setSupplierList] = useState<Supplier[]>(suppliers);
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id || "");
  const [showAddSupplier, setShowAddSupplier] = useState(false);
  const [newSupName, setNewSupName] = useState("");
  const [newSupPhone, setNewSupPhone] = useState("");
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [purchaseDate, setPurchaseDate] = useState(new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState<"confirmed" | "draft">("confirmed");

  const [items, setItems] = useState<{
    variant_id: string;
    item_name?: string;
    quantity: number;
    unit_cost: number;
  }[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // AI Invoice Scanner State
  const [isScanning, setIsScanning] = useState(false);
  const [scanStage, setScanStage] = useState("Scanning Wholesale Invoice...");
  const [scanResult, setScanResult] = useState<ParsedInvoiceResult | null>(null);
  const [autoUpdateMargins, setAutoUpdateMargins] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function compressImageToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxDim = 1600;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("Could not initialize image compressor."));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Failed to load image file."));
      };
      img.src = url;
    });
  }

  function readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error("Failed to read invoice file."));
      reader.readAsDataURL(file);
    });
  }

  async function handleScanFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    const isImage = file.type.startsWith("image/");
    const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (!isImage && file.size > 3 * 1024 * 1024) {
      setError("PDF file is too large (max 3 MB for Vercel). Please upload a smaller PDF or a photo.");
      e.target.value = "";
      return;
    }

    setIsScanning(true);
    setScanStage(isPdf ? "Extracting Text from PDF..." : "Compressing & Reading Bill with Free OCR...");
    setError(null);

    try {
      const base64 = isImage
        ? await compressImageToDataUrl(file)
        : await readFileAsDataUrl(file);

      let ocrText = "";
      if (isImage) {
        try {
          const { createWorker } = await import("tesseract.js");
          const worker = await createWorker("eng");
          const { data } = await worker.recognize(base64);
          ocrText = data?.text || "";
          await worker.terminate();
        } catch (ocrErr) {
          console.warn("Client Tesseract OCR failed:", ocrErr);
        }
      } else if (isPdf) {
        try {
          const pdfjsLib = await import("pdfjs-dist");
          pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;
          const arrayBuffer = await file.arrayBuffer();
          const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
          const pageLines: string[] = [];
          const maxPages = Math.min(pdf.numPages, 5);

          for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
            const page = await pdf.getPage(pageNum);
            const content = await page.getTextContent();
            const rows: { y: number; items: { x: number; str: string }[] }[] = [];

            for (const item of content.items as any[]) {
              if (!item.str || !item.str.trim()) continue;
              const x = item.transform?.[4] ?? 0;
              const y = Math.round((item.transform?.[5] ?? 0) / 4) * 4;
              let row = rows.find((r) => Math.abs(r.y - y) <= 4);
              if (!row) {
                row = { y, items: [] };
                rows.push(row);
              }
              row.items.push({ x, str: item.str.trim() });
            }

            rows.sort((a, b) => b.y - a.y);
            for (const r of rows) {
              r.items.sort((a, b) => a.x - b.x);
              pageLines.push(r.items.map((i) => i.str).join(" "));
            }
          }

          ocrText = pageLines.join("\n").trim();

          // Fallback for scanned-image PDFs with no text layer
          if (!ocrText && pdf.numPages >= 1) {
            setScanStage("Scanned PDF detected — running Free OCR...");
            const firstPage = await pdf.getPage(1);
            const viewport = firstPage.getViewport({ scale: 1.8 });
            const canvas = document.createElement("canvas");
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              await firstPage.render({ canvasContext: ctx, viewport, canvas } as any).promise;
              const imgDataUrl = canvas.toDataURL("image/jpeg", 0.85);
              const { createWorker } = await import("tesseract.js");
              const worker = await createWorker("eng");
              const { data } = await worker.recognize(imgDataUrl);
              ocrText = data?.text || "";
              await worker.terminate();
            }
          }
        } catch (pdfErr) {
          console.warn("Client PDF extraction failed:", pdfErr);
        }
      }

      setScanStage("Matching Items & Margin Guard...");
      const res = await parseSupplierInvoiceAction({
        fileBase64: base64,
        fileName: file.name,
        fileType: isImage ? "image/jpeg" : file.type,
        ocrText,
      });
      applyScanResult(res);
    } catch (err: any) {
      setError(err?.message || "Failed to scan invoice file. Please try again.");
    } finally {
      setIsScanning(false);
      setScanStage("Scanning Wholesale Invoice...");
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleSampleScan(templateId: "vkc-wholesale" | "safary-bags") {
    setIsScanning(true);
    setError(null);
    try {
      const res = await parseSupplierInvoiceAction({ sampleTemplateId: templateId });
      applyScanResult(res);
    } catch (err: any) {
      setError(err?.message || "Failed to load sample invoice template.");
    } finally {
      setIsScanning(false);
    }
  }

  function applyScanResult(res: ParsedInvoiceResult) {
    if (!res.success) {
      setError(res.error || "Failed to parse invoice.");
      return;
    }

    setScanResult(res);

    if (res.matchedSupplierId) {
      setSupplierId(res.matchedSupplierId);
    }
    if (res.invoiceNumber) {
      setInvoiceNumber(res.invoiceNumber);
    }
    if (res.invoiceDate) {
      setPurchaseDate(res.invoiceDate);
    }

    if (res.items && res.items.length > 0) {
      const newItems = res.items.map((it) => ({
        variant_id: it.matchedVariantId || variants[0]?.id || "",
        item_name: it.matchedVariantName || it.description || "",
        quantity: it.quantity,
        unit_cost: it.unitCost,
      }));
      setItems(newItems);
    }
  }

  function addItemRow() {
    const firstVar = variants[0];
    setItems([
      ...items,
      {
        variant_id: firstVar?.id || "",
        item_name: firstVar ? `${firstVar.product.name} — ${firstVar.colour}, Size ${firstVar.size}` : "",
        quantity: 10,
        unit_cost: firstVar?.product.cost_price || 200,
      },
    ]);
  }

  function removeItemRow(index: number) {
    setItems(items.filter((_, idx) => idx !== index));
  }

  function updateItem(index: number, field: string, val: any) {
    const updated = [...items];
    if (field === "variant_id") {
      const v = variants.find((vr) => vr.id === val);
      updated[index] = {
        ...updated[index],
        variant_id: val,
        unit_cost: v?.product.cost_price || updated[index].unit_cost,
      };
    } else if (field === "subtotal") {
      const newSubtotal = Math.max(0, Number(val) || 0);
      const qty = updated[index].quantity > 0 ? updated[index].quantity : 1;
      updated[index] = {
        ...updated[index],
        unit_cost: Number((newSubtotal / qty).toFixed(2)),
      };
    } else {
      updated[index] = { ...updated[index], [field]: val };
    }
    setItems(updated);
  }

  const grandTotal = items.reduce((acc, i) => acc + (i.quantity || 0) * (i.unit_cost || 0), 0);

  async function handleQuickAddSupplier() {
    if (!newSupName.trim() || !newSupPhone.trim()) {
      setError("Enter both supplier name and phone number.");
      return;
    }
    setAddingSupplier(true);
    setError(null);
    const res = await createSupplierAction({
      name: newSupName.trim(),
      phone: newSupPhone.trim(),
    });
    if (res?.error) {
      setError(res.error);
    } else if (res?.supplier) {
      setSupplierList((prev) => [...prev, res.supplier!]);
      setSupplierId(res.supplier.id);
      setNewSupName("");
      setNewSupPhone("");
      setShowAddSupplier(false);
    }
    setAddingSupplier(false);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!supplierId || !invoiceNumber.trim()) {
      setError("Supplier and invoice number are required.");
      return;
    }

    if (items.length === 0) {
      setError("Please add at least one item to the invoice.");
      return;
    }

    setLoading(true);

    try {
      const marginUpdates =
        autoUpdateMargins && scanResult && scanResult.marginAlertCount > 0
          ? scanResult.items
              .filter((it) => it.costIncreased && it.matchedProductId)
              .map((it) => ({
                productId: it.matchedProductId!,
                newCostPrice: it.unitCost,
                newSellingPrice: it.recommendedSellingPrice,
              }))
          : [];

      const [res] = await Promise.all([
        createPurchaseEntryAction({
          supplier_id: supplierId,
          invoice_number: invoiceNumber.trim(),
          purchase_date: purchaseDate,
          status,
          items: items.map((i) => ({
            variant_id: i.variant_id,
            item_name: i.item_name,
            quantity: Number(i.quantity),
            unit_cost: Number(i.unit_cost),
          })),
        }),
        marginUpdates.length > 0
          ? applyMarginPriceUpdatesAction(marginUpdates).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (res?.error) {
        setError(res.error);
        setLoading(false);
        return;
      }

      router.push("/admin/purchases");
      router.refresh();
    } catch (err: any) {
      setError(err?.message || "Failed to save purchase invoice. Please try again.");
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="w-full space-y-6 pb-12">
      {/* Top Bar */}
      <div className="flex items-center justify-between">
        <Link
          href="/admin/purchases"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition"
        >
          <ArrowLeft className="w-4 h-4" /> Back to Purchases
        </Link>
        <div className="flex items-center gap-2">
          <Link
            href="/admin/purchases"
            className="px-3.5 py-1.5 border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-medium rounded-lg transition"
          >
            Cancel
          </Link>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-lg shadow-xs transition disabled:opacity-50"
          >
            {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save & Confirm Stock-In
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-xs text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
          <span>{error}</span>
        </div>
      )}

      {/* AI Document Processing Card */}
      <div className="relative overflow-hidden bg-gradient-to-br from-[#111a2e] via-[#0d1424] to-[#162036] text-[#f4f7fc] p-5 rounded-[22px] border border-[#1e2a44] shadow-md space-y-4">
        <div className="pointer-events-none absolute -top-20 -right-20 w-56 h-56 rounded-full bg-[#1f5fff]/15 blur-3xl" />
        <div className="relative flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[#1f5fff]/20 border border-[#1f5fff]/40 text-[#5b8cff] flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-[#5b8cff] animate-pulse" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[#f4f7fc] flex items-center gap-1.5">
                AI Document Processing <span className="text-2xs font-semibold px-2 py-0.5 rounded-full bg-[#1f5fff]/20 text-[#5b8cff] border border-[#1f5fff]/30">Smart Invoice Scanner</span>
              </h2>
              <p className="text-2xs text-[#8896b3]">
                Upload or photograph a wholesale supplier invoice. AI will extract supplier, bill number, line items, and quantities automatically.
              </p>
            </div>
          </div>

          {/* Hidden File Input */}
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleScanFile}
            accept="image/*,.pdf"
            className="hidden"
          />

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isScanning}
              onClick={() => fileInputRef.current?.click()}
              className="px-3.5 py-2 bg-[#1f5fff] hover:bg-blue-600 text-white rounded-xl text-xs font-semibold shadow-[0_4px_14px_rgba(31,95,255,0.35)] transition flex items-center gap-1.5 disabled:opacity-50"
            >
              {isScanning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Scanning Document...
                </>
              ) : (
                <>
                  <Upload className="w-3.5 h-3.5" /> Upload Invoice Bill
                </>
              )}
            </button>
          </div>
        </div>

        {/* Quick Instant Demo Samples */}
        <div className="relative pt-2 border-t border-[#1e2a44] flex flex-wrap items-center gap-2 text-2xs">
          <span className="text-[#8896b3]">Quick Test Templates:</span>
          <button
            type="button"
            disabled={isScanning}
            onClick={() => handleSampleScan("vkc-wholesale")}
            className="px-2.5 py-1 rounded-lg bg-[#162036] hover:bg-[#1e2a44] text-[#5b8cff] border border-[#1e2a44] transition flex items-center gap-1"
          >
            <span>⚡</span> VKC Footwear Bill (60 pairs)
          </button>
          <button
            type="button"
            disabled={isScanning}
            onClick={() => handleSampleScan("safary-bags")}
            className="px-2.5 py-1 rounded-lg bg-[#162036] hover:bg-[#1e2a44] text-[#5b8cff] border border-[#1e2a44] transition flex items-center gap-1"
          >
            <span>⚡</span> Safari Backpacks & Ortho Bill (50 items)
          </button>
        </div>

        {/* Laser Scan Motion Graphic while AI is processing */}
        {isScanning && (
          <div className="p-4 rounded-xl bg-[#0b1120]/80 border border-[#1f5fff]/40 flex items-center gap-4 animate-scale-in">
            <div className="relative w-14 h-16 rounded-lg bg-[#111a2e] border border-[#1f5fff]/40 flex flex-col justify-center gap-1.5 p-2 overflow-hidden shrink-0">
              <div className="h-1 w-8 bg-[#1e2a44] rounded" />
              <div className="h-1 w-10 bg-[#1e2a44] rounded" />
              <div className="h-1 w-6 bg-[#1e2a44] rounded" />
              <div className="h-1 w-9 bg-[#1e2a44] rounded" />
              {/* Sweeping Blue Laser Beam */}
              <div className="absolute left-0 right-0 h-0.5 bg-[#5b8cff] shadow-[0_0_10px_2px_rgba(31,95,255,0.9)] animate-laser-scan" />
            </div>
            <div className="space-y-1 text-xs">
              <p className="font-bold text-[#5b8cff] flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#5b8cff]" />
                {scanStage}
              </p>
              <p className="text-2xs text-slate-300">
                Reading supplier details, matching slipper & bag SKUs, and checking Smart Margin Guard...
              </p>
            </div>
          </div>
        )}

        {/* Scan Confirmation Notice if scanned */}
        {scanResult && scanResult.success && !isScanning && (
          <div className="space-y-2.5 animate-fade-up">
            {scanResult.confidence === "simulated" ? (
              <div className="p-3 rounded-xl bg-amber-950/70 border border-amber-500/40 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 overflow-hidden">
                <div className="flex items-start sm:items-center gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
                  <span className="break-words min-w-0">
                    <strong>Simulated Mode:</strong> {scanResult.rawSummary}
                  </span>
                </div>
                <span className="self-start sm:self-auto text-2xs font-semibold px-2 py-0.5 rounded-full bg-amber-900 text-amber-300 shrink-0">
                  Demo Fallback
                </span>
              </div>
            ) : (
              <div className="p-3 rounded-xl bg-emerald-950/70 border border-emerald-500/40 text-emerald-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 overflow-hidden">
                <div className="flex items-start sm:items-center gap-2 min-w-0">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
                  <span className="break-words min-w-0">
                    <strong>AI Recognized:</strong> {scanResult.rawSummary} Extracted {scanResult.items.length} line items (Total {formatCurrency(scanResult.totalAmount)}).
                  </span>
                </div>
                <span className="self-start sm:self-auto text-2xs font-semibold px-2 py-0.5 rounded-full bg-emerald-900 text-emerald-300 shrink-0">
                  Form Auto-Filled ✓
                </span>
              </div>
            )}

            {scanResult.ocrRawText && (
              <details className="p-3 rounded-xl bg-slate-950/60 border border-white/10 text-2xs text-slate-300">
                <summary className="cursor-pointer font-semibold text-[#5b8cff] select-none">
                  View Raw OCR Text Read from Image
                </summary>
                <pre className="mt-2 whitespace-pre-wrap font-mono text-2xs text-slate-300/90 max-h-40 overflow-y-auto">
                  {scanResult.ocrRawText}
                </pre>
              </details>
            )}

            {/* Smart Margin Guard Alert */}
            {scanResult.marginAlertCount > 0 && (
              <div className="p-3.5 rounded-xl bg-amber-950/80 border border-amber-500/50 text-amber-100 text-xs space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-amber-300">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>Smart Margin Guard: Wholesale Cost Increased on {scanResult.marginAlertCount} Item(s)</span>
                  </div>
                  <label className="flex items-center gap-1.5 text-2xs font-semibold cursor-pointer bg-amber-900/60 px-2.5 py-1 rounded-lg border border-amber-500/30">
                    <input
                      type="checkbox"
                      checked={autoUpdateMargins}
                      onChange={(e) => setAutoUpdateMargins(e.target.checked)}
                      className="rounded text-amber-500"
                    />
                    Auto-Adjust Retail Price on Save
                  </label>
                </div>
                <div className="space-y-1 pl-6 text-2xs text-amber-200/90">
                  {scanResult.items
                    .filter((it) => it.costIncreased)
                    .map((it, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <TrendingUp className="w-3 h-3 text-amber-400 shrink-0" />
                        <span>
                          <strong>{it.matchedVariantName}:</strong> {it.marginWarning}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Invoice Meta Box */}
      <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
          <Truck className="w-4 h-4 text-blue-600" />
          <h2 className="text-sm font-semibold text-slate-900">Purchase Invoice Details</h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-slate-700 dark:text-[#8896b3]">
                Supplier *
              </label>
              <button
                type="button"
                onClick={() => setShowAddSupplier((prev) => !prev)}
                className="text-2xs font-semibold text-[#5b8cff] hover:underline"
              >
                {showAddSupplier ? "Close" : "+ Quick Add"}
              </button>
            </div>
            <select
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 dark:border-[#1e2a44] bg-white dark:bg-[#162036] rounded-lg text-xs text-slate-900 dark:text-[#f4f7fc] focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              {supplierList.length === 0 ? (
                <option value="">No suppliers yet — click + Quick Add</option>
              ) : (
                supplierList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))
              )}
            </select>
            {showAddSupplier && (
              <div className="mt-2 p-2.5 rounded-lg bg-slate-50 dark:bg-[#162036] border border-slate-200 dark:border-[#1e2a44] space-y-2">
                <input
                  type="text"
                  placeholder="Supplier Name"
                  value={newSupName}
                  onChange={(e) => setNewSupName(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-[#1e2a44] bg-white dark:bg-[#0d1424] text-xs text-slate-900 dark:text-[#f4f7fc]"
                />
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    placeholder="Phone"
                    value={newSupPhone}
                    onChange={(e) => setNewSupPhone(e.target.value)}
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded border border-slate-300 dark:border-[#1e2a44] bg-white dark:bg-[#0d1424] text-xs text-slate-900 dark:text-[#f4f7fc]"
                  />
                  <button
                    type="button"
                    disabled={addingSupplier}
                    onClick={handleQuickAddSupplier}
                    className="px-2.5 py-1.5 rounded bg-[#1f5fff] hover:bg-blue-600 text-white text-xs font-semibold shrink-0 disabled:opacity-50"
                  >
                    {addingSupplier ? "..." : "Save"}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Supplier Invoice # *
            </label>
            <input
              type="text"
              required
              placeholder="e.g., INV-94812"
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-900 uppercase font-mono focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Purchase Date *
            </label>
            <input
              type="date"
              required
              value={purchaseDate}
              onChange={(e) => setPurchaseDate(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Stock In Status
            </label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as any)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="confirmed">Confirmed (Add to Stock Now)</option>
              <option value="draft">Draft (Do Not Stock In Yet)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Slipper Items to Stock In */}
      <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Package className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900">Purchased Slipper Items</h2>
          </div>
          <span className="text-xs font-semibold text-slate-800">
            Total Purchase Cost: {formatCurrency(grandTotal)}
          </span>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded-lg">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-500 text-2xs border-b border-slate-200">
              <tr>
                <th className="py-2.5 px-3 font-semibold">Slipper Variant</th>
                <th className="py-2.5 px-3 font-semibold w-28">Quantity</th>
                <th className="py-2.5 px-3 font-semibold w-32">Unit Cost (₹)</th>
                <th className="py-2.5 px-3 font-semibold w-32 text-right">Subtotal</th>
                <th className="py-2.5 px-3 font-semibold text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1e2a44]">
              {items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-xs text-slate-400 dark:text-[#8896b3]">
                    No items added yet. Upload/scan an invoice above or click &quot;+ Add Item Row&quot;.
                  </td>
                </tr>
              ) : (
                items.map((row, idx) => (
                <tr key={idx}>
                  <td className="py-2 px-3">
                    {variants.length === 0 ? (
                      <input
                        type="text"
                        placeholder="Enter purchased item name (e.g., Men Slides)"
                        value={row.item_name || ""}
                        onChange={(e) => updateItem(idx, "item_name", e.target.value)}
                        className="w-full px-2.5 py-2 border border-slate-200 dark:border-[#1e2a44] bg-white dark:bg-[#162036] rounded-lg text-xs text-slate-900 dark:text-[#f4f7fc]"
                      />
                    ) : (
                      <select
                        value={row.variant_id}
                        onChange={(e) => updateItem(idx, "variant_id", e.target.value)}
                        className="w-full px-2.5 py-2 border border-slate-200 dark:border-[#1e2a44] bg-white dark:bg-[#162036] rounded-lg text-xs text-slate-900 dark:text-[#f4f7fc]"
                      >
                        {variants.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.product.name} — {v.colour}, Size {v.size} ({v.sku})
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td className="py-2 px-3">
                    <input
                      type="number"
                      min="1"
                      required
                      value={row.quantity}
                      onChange={(e) => updateItem(idx, "quantity", parseInt(e.target.value) || 0)}
                      className="w-full px-2 py-1.5 border border-slate-200 rounded text-xs font-semibold text-slate-900"
                    />
                  </td>
                  <td className="py-2 px-3">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      required
                      value={row.unit_cost}
                      onChange={(e) => updateItem(idx, "unit_cost", parseFloat(e.target.value) || 0)}
                      className="w-full px-2 py-1.5 border border-slate-200 rounded text-xs font-semibold text-slate-900"
                    />
                  </td>
                  <td className="py-2 px-3">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      required
                      value={Number((row.quantity * row.unit_cost).toFixed(2))}
                      onChange={(e) => updateItem(idx, "subtotal", parseFloat(e.target.value) || 0)}
                      className="w-full px-2 py-1.5 border border-slate-200 dark:border-[#1e2a44] bg-white dark:bg-[#162036] rounded text-xs font-semibold text-slate-900 dark:text-[#f4f7fc] text-right"
                      aria-label="Editable subtotal"
                    />
                  </td>
                  <td className="py-2 px-3 text-center">
                    <button
                      type="button"
                      onClick={() => removeItemRow(idx)}
                      className="p-1 text-slate-400 hover:text-red-600 transition"
                      title="Remove row"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="button"
            onClick={addItemRow}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 dark:border-[#1e2a44] text-slate-700 dark:text-[#f4f7fc] hover:bg-slate-50 dark:hover:bg-[#162036] text-xs font-semibold rounded-lg transition"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Another Slipper Line
          </button>
        </div>
      </div>
    </form>
  );
}
