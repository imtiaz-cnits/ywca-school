'use client';

import CustomSelect from '@/components/CustomSelect';
import FlatpickrCalendar from '@/components/FlatpickrCalendar';
import { TablePagination, TableTopControls, useTableControls } from '@/components/TableControls';
import { APP_CONFIG, ATTENDANCE_STATUS_LABELS } from '@/lib/constants';
import { format } from 'date-fns';
import {
  AlertCircle,
  Check,
  Clock,
  Edit2,
  Eye,
  Fingerprint,
  Printer,
  RefreshCw,
  Search,
  UserCheck,
  UserX,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';

interface PrintSheetChunk<T> {
  pageNumber: number;
  startIndex: number;
  rows: T[];
  isFirst: boolean;
  isLast: boolean;
}

const PRINT_FIRST_PAGE_FINAL_MAX = 32; // Page 1 when also final page (Header + Summary + Rows + Signature)
const PRINT_FIRST_PAGE_MAX = 36;       // Page 1 when more pages follow (Header + Summary + Rows)
const PRINT_NEXT_PAGE_MAX = 42;        // Continuation pages (Compact Header + Rows)
const PRINT_LAST_PAGE_MAX = 38;        // Final continuation page (Compact Header + Rows + Signature)
const PRINT_MIN_CARRYOVER_ROWS = 4;    // Move last few rows + signature to next page if room is tight

function paginatePrintRows<T>(rows: T[]): PrintSheetChunk<T>[] {
  if (rows.length === 0) {
    return [{ pageNumber: 1, startIndex: 0, rows: [], isFirst: true, isLast: true }];
  }

  if (rows.length <= PRINT_FIRST_PAGE_FINAL_MAX) {
    return [{ pageNumber: 1, startIndex: 0, rows, isFirst: true, isLast: true }];
  }

  const sheets: PrintSheetChunk<T>[] = [];
  let cursor = 0;

  let firstCount = PRINT_FIRST_PAGE_MAX;
  if (rows.length <= PRINT_FIRST_PAGE_MAX) {
    firstCount = Math.max(1, rows.length - PRINT_MIN_CARRYOVER_ROWS);
  }
  sheets.push({
    pageNumber: 1,
    startIndex: 0,
    rows: rows.slice(0, firstCount),
    isFirst: true,
    isLast: false,
  });
  cursor = firstCount;

  while (cursor < rows.length) {
    const remaining = rows.length - cursor;
    const pageNumber = sheets.length + 1;

    if (remaining <= PRINT_LAST_PAGE_MAX) {
      sheets.push({
        pageNumber,
        startIndex: cursor,
        rows: rows.slice(cursor),
        isFirst: false,
        isLast: true,
      });
      cursor = rows.length;
    } else if (remaining <= PRINT_NEXT_PAGE_MAX) {
      const take = Math.max(1, remaining - PRINT_MIN_CARRYOVER_ROWS);
      sheets.push({
        pageNumber,
        startIndex: cursor,
        rows: rows.slice(cursor, cursor + take),
        isFirst: false,
        isLast: false,
      });
      cursor += take;
    } else {
      sheets.push({
        pageNumber,
        startIndex: cursor,
        rows: rows.slice(cursor, cursor + PRINT_NEXT_PAGE_MAX),
        isFirst: false,
        isLast: false,
      });
      cursor += PRINT_NEXT_PAGE_MAX;
    }
  }

  return sheets;
}

export default function StaffAttendancePage() {
  const [fromDate, setFromDate] = useState(format(new Date(), 'dd-MM-yyyy'));
  const [toDate, setToDate] = useState(format(new Date(), 'dd-MM-yyyy'));
  
    const handleFromDateChange = (val: string) => {
      setFromDate(val);
      if (!val) return;
      const fromMatch = val.match(/^(\d{2})-(\d{2})-(\d{4})/);
      const toMatch = toDate.match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (fromMatch && toMatch) {
        const fromTime = new Date(Number(fromMatch[3]), Number(fromMatch[2]) - 1, Number(fromMatch[1])).getTime();
        const toTime = new Date(Number(toMatch[3]), Number(toMatch[2]) - 1, Number(toMatch[1])).getTime();
        if (toTime < fromTime) {
          setToDate(val);
        }
      }
    };
  
    const handleToDateChange = (val: string) => {
      if (!val) {
        setToDate('');
        return;
      }
      const fromMatch = fromDate.match(/^(\d{2})-(\d{2})-(\d{4})/);
      const toMatch = val.match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (fromMatch && toMatch) {
        const fromTime = new Date(Number(fromMatch[3]), Number(fromMatch[2]) - 1, Number(fromMatch[1])).getTime();
        const toTime = new Date(Number(toMatch[3]), Number(toMatch[2]) - 1, Number(toMatch[1])).getTime();
        if (toTime < fromTime) {
          setToDate(fromDate);
          return;
        }
      }
      setToDate(val);
    };
  const [type, setType] = useState<'TEACHER' | 'STAFF' | ''>('');

  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<any[]>([]);
  const [isRange, setIsRange] = useState(false);
  const [activeDaysCount, setActiveDaysCount] = useState(1);
  const [employeeCount, setEmployeeCount] = useState(0);
  const [summary, setSummary] = useState({
    total: 0,
    present: 0,
    late: 0,
    underReview: 0,
    absent: 0,
    excused: 0,
  });

  // Manual Time Adjustment Modal State
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [selectedStaff, setSelectedStaff] = useState<any | null>(null);
  const [manualInTime, setManualInTime] = useState('08:30 AM');
  const [manualOutTime, setManualOutTime] = useState('02:00 PM');
  const [manualStatus, setManualStatus] = useState<string>('PRESENT');
  const [manualRemark, setManualRemark] = useState('');
  const [savingManual, setSavingManual] = useState(false);

  // Web View Print Preview Modal State
  const [showPrintPreview, setShowPrintPreview] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const {
    searchTerm,
    setSearchTerm,
    pageSize,
    setPageSize,
    currentPage,
    setCurrentPage,
    paginatedData: paginatedReport,
    filteredData: filteredReport,
    totalEntries,
    totalPages,
    startIndex,
    endIndex,
  } = useTableControls({
    data: report,
    initialPageSize: 10,
    filterFn: (item, q) =>
      Boolean(
        item.name?.toLowerCase().includes(q) ||
        item.employeeCode?.toLowerCase().includes(q) ||
        item.date?.toLowerCase().includes(q) ||
        item.displayDate?.toLowerCase().includes(q) ||
        item.dateDdMmYyyy?.toLowerCase().includes(q) ||
        item.designation?.toLowerCase().includes(q) ||
        item.type?.toLowerCase().includes(q) ||
        item.status?.toLowerCase().includes(q) ||
        item.leaveType?.toLowerCase().includes(q) ||
        item.phone?.toLowerCase().includes(q)
      ),
  });

  // Dynamically reflect filtered summary when searching (e.g. single staff across a month)
  const displaySummary = useMemo(() => {
    if (!searchTerm.trim()) return summary;
    return {
      total: filteredReport.length,
      present: filteredReport.filter((r) => r.status === 'PRESENT').length,
      late: filteredReport.filter((r) => r.status === 'LATE').length,
      underReview: filteredReport.filter((r) => r.status === 'UNDER_REVIEW').length,
      absent: filteredReport.filter((r) => r.status === 'ABSENT').length,
      excused: filteredReport.filter((r) => r.status === 'EXCUSED').length,
    };
  }, [searchTerm, summary, filteredReport]);

  const fetchAttendance = useCallback(async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      const dateParam = fromDate && toDate && fromDate !== toDate ? `${fromDate} to ${toDate}` : fromDate;
      if (dateParam) params.append('date', dateParam);
      if (type) params.append('type', type);

      const res = await fetch(`/api/attendance/employee?${params.toString()}`);
      const data = await res.json();
      if (data.success) {
        setReport(data.report || []);
        setIsRange(Boolean(data.isRange));
        setActiveDaysCount(typeof data.activeDaysCount === 'number' ? data.activeDaysCount : 1);
        setEmployeeCount(typeof data.employeeCount === 'number' ? data.employeeCount : (data.report?.length || 0));
        setSummary(
          data.summary || {
            total: 0,
            present: 0,
            late: 0,
            underReview: 0,
            absent: 0,
            excused: 0,
          }
        );
      }
    } catch {
      toast.error('Failed to load employee attendance');
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate, type]);

  useEffect(() => {
    fetchAttendance();
  }, [fetchAttendance]);

  const displayDateText = useMemo(() => {
    if (!fromDate) return '';
    const parseAny = (s: string) => {
      const match = s.trim().match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (match) return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
      return new Date(s);
    };
    if (fromDate !== toDate && toDate) {
      const [start, end] = [fromDate, toDate];
      try {
        return `${format(parseAny(start), 'dd MMM yyyy')} to ${format(parseAny(end), 'dd MMM yyyy')}`;
      } catch {
        return `${fromDate} to ${toDate}`;
      }
    }
    try {
      return format(parseAny(fromDate), 'dd MMMM yyyy (EEEE)');
    } catch {
      return fromDate;
    }
  }, [fromDate, toDate]);

  // Open Manual Entry Modal
  const openManualModal = (item: any) => {
    setSelectedStaff(item);
    setManualInTime(item.inTime && item.inTime !== '-' ? item.inTime : '08:30 AM');
    setManualOutTime(item.outTime && item.outTime !== '-' ? item.outTime : '02:00 PM');
    setManualStatus(item.status === 'UNDER_REVIEW' ? 'PRESENT' : item.status || 'PRESENT');
    setManualRemark(item.remark || '');
    setManualModalOpen(true);
  };

  // Save Manual Attendance
  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStaff) return;

    // Determine target single date string (row's specific date in multi-day range mode)
    const targetDate = selectedStaff.date || fromDate;

    try {
      setSavingManual(true);
      const res = await fetch('/api/attendance/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: targetDate,
          type: 'EMPLOYEE',
          items: [
            {
              employeeId: selectedStaff.employeeId,
              inTime: manualInTime.trim() === '' || manualInTime === '-' ? null : manualInTime.trim(),
              outTime: manualOutTime.trim() === '' || manualOutTime === '-' ? null : manualOutTime.trim(),
              status: manualStatus,
              remark: manualRemark.trim() || null,
            },
          ],
        }),
      });

      const resData = await res.json();
      if (!res.ok || !resData.success) {
        toast.error(resData.message || 'Failed to update attendance');
        return;
      }

      toast.success(`Attendance updated for ${selectedStaff.name}`);
      setManualModalOpen(false);
      fetchAttendance();
    } catch (err: any) {
      toast.error(err.message || 'Network error saving attendance');
    } finally {
      setSavingManual(false);
    }
  };

  const handlePrint = () => {
    setShowPrintPreview(false);
    setTimeout(() => {
      window.print();
    }, 150);
  };

  const printSheets = useMemo(() => paginatePrintRows(filteredReport), [filteredReport]);
  const totalPrintPages = printSheets.length;
  const printedTimestamp = useMemo(() => format(new Date(), 'dd/MM/yyyy hh:mm a'), [filteredReport, showPrintPreview]);

  const renderPrintSheetContent = (sheet: PrintSheetChunk<any>, isPreview: boolean) => {
    const colWidths = isRange
      ? ['4.5%', '11%', '8.5%', '19%', '13.5%', '7.5%', '9.5%', '9.5%', '7.5%', '9.5%']
      : ['5%', '9%', '23%', '16%', '8%', '10%', '10%', '9%', '10%'];

    return (
      <>
        {/* Top Content Area */}
        <div className="w-full shrink-0">
          {sheet.isFirst ? (
            <>
              {/* Official YWCA Letterhead (Page 1 Only) */}
              <div className="border-b-2 border-slate-900 pb-2 mb-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/logo.svg" alt="YWCA Logo" className="w-11 h-11 object-contain" />
                    <div>
                      <h1 className="text-[15px] font-black uppercase tracking-wide text-slate-950 leading-tight">
                        Young Women&apos;s Christian Association (YWCA), Pabna
                      </h1>
                      <p className="text-[10px] text-slate-700 font-medium">
                        Mission House, Dakshin Raghabpur, Pabna, Bangladesh
                      </p>
                      <p className="text-[9px] text-slate-600">
                        Phone: 01717644822, 02588845479 • Email: ywca.pabna@yahoo.com
                      </p>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="inline-block px-2 py-0.5 border border-slate-900 text-slate-950 text-[9px] font-bold uppercase tracking-wider rounded">
                      Official Report
                    </span>
                    <p className="text-[8.5px] text-slate-500 font-mono mt-0.5">
                      Printed: {printedTimestamp}
                    </p>
                  </div>
                </div>

                <div className="mt-1.5 pt-1.5 border-t border-slate-300 flex items-center justify-between text-[10.5px]">
                  <h2 className="font-extrabold uppercase tracking-wider text-slate-950">
                    {isRange
                      ? 'Teachers & Staff Attendance Register (Date Range)'
                      : 'Daily Teachers & Staff Attendance Register'}
                  </h2>
                  <div className="text-slate-700">
                    <span>
                      Date: <strong className="text-slate-950">{displayDateText}</strong>
                    </span>
                    <span className="ml-3 font-mono text-[9.5px] text-slate-500">
                      Page {sheet.pageNumber} of {totalPrintPages}
                    </span>
                  </div>
                </div>
              </div>

              {/* Executive Attendance Summary Strip (Page 1 Only) */}
              <div className="mb-2">
                <table className="w-full text-xs border border-slate-900 text-center border-collapse bg-white">
                  <thead>
                    <tr className="text-slate-950 font-bold uppercase text-[8.5px] tracking-wider border-b border-slate-900 bg-white">
                      <th className="py-0.5 px-1 border-r border-slate-900">
                        {isRange ? 'Total Records' : 'Total Staff'}
                      </th>
                      <th className={`py-0.5 px-1 border-r border-slate-900 ${isPreview ? 'text-emerald-800' : ''}`}>Present</th>
                      <th className={`py-0.5 px-1 border-r border-slate-900 ${isPreview ? 'text-amber-800' : ''}`}>Late</th>
                      <th className={`py-0.5 px-1 border-r border-slate-900 ${isPreview ? 'text-purple-800' : ''}`}>Under Review</th>
                      <th className={`py-0.5 px-1 border-r border-slate-900 ${isPreview ? 'text-rose-800' : ''}`}>Absent</th>
                      <th className="py-0.5 px-1 border-r border-slate-900">Excused</th>
                      <th className={`py-0.5 px-1 ${isPreview ? 'text-indigo-950' : ''}`}>Attendance Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="font-bold text-slate-950 text-[10.5px] bg-white">
                      <td className="py-0.5 px-1 border-r border-slate-900 font-mono">{displaySummary.total}</td>
                      <td className={`py-0.5 px-1 border-r border-slate-900 font-mono ${isPreview ? 'text-emerald-700' : ''}`}>{displaySummary.present}</td>
                      <td className={`py-0.5 px-1 border-r border-slate-900 font-mono ${isPreview ? 'text-amber-700' : ''}`}>{displaySummary.late}</td>
                      <td className={`py-0.5 px-1 border-r border-slate-900 font-mono ${isPreview ? 'text-purple-700' : ''}`}>{displaySummary.underReview || 0}</td>
                      <td className={`py-0.5 px-1 border-r border-slate-900 font-mono ${isPreview ? 'text-rose-700' : ''}`}>{displaySummary.absent}</td>
                      <td className={`py-0.5 px-1 border-r border-slate-900 font-mono ${isPreview ? 'text-slate-600' : ''}`}>{displaySummary.excused}</td>
                      <td className={`py-0.5 px-1 font-mono font-extrabold ${isPreview ? 'text-indigo-950' : ''}`}>
                        {displaySummary.total > 0
                          ? Math.round(((displaySummary.present + displaySummary.late) / displaySummary.total) * 100)
                          : 0}%
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            /* Continuation Page Compact Header */
            <div className="border-b border-slate-900 pb-1 mb-1.5 flex items-center justify-between text-[9.5px]">
              <span className="font-extrabold uppercase tracking-wider text-slate-950">
                YWCA, Pabna — Staff Attendance Register (Continued)
              </span>
              <span className="text-slate-700">
                Date: <strong className="text-slate-950">{displayDateText}</strong>
                <span className="ml-3 font-mono text-slate-500">
                  Page {sheet.pageNumber} of {totalPrintPages}
                </span>
              </span>
            </div>
          )}

          {/* Fixed-Layout Compact Tabular Register (Repeats thead on every sheet) */}
          <table className="print-table-fixed w-full text-left border border-slate-900 border-collapse bg-white table-fixed">
            <colgroup>
              {colWidths.map((w, i) => (
                <col key={i} style={{ width: w }} />
              ))}
            </colgroup>
            <thead>
              <tr className="text-slate-950 font-bold uppercase text-[8.5px] tracking-wider border-b border-slate-900 bg-white h-[6.5mm]">
                <th className="px-1 border-r border-slate-900 text-center">SL</th>
                {isRange && (
                  <th className="px-1 border-r border-slate-900 text-center">Date</th>
                )}
                <th className="px-1 border-r border-slate-900">Code</th>
                <th className="px-1.5 border-r border-slate-900">Staff Name</th>
                <th className="px-1.5 border-r border-slate-900">Designation</th>
                <th className="px-1 border-r border-slate-900 text-center">Type</th>
                <th className="px-1 border-r border-slate-900 text-center">In-Time</th>
                <th className="px-1 border-r border-slate-900 text-center">Out-Time</th>
                <th className="px-1 border-r border-slate-900 text-center">Leave</th>
                <th className="px-1 text-center">Status</th>
              </tr>
            </thead>
            <tbody>
              {sheet.rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={isRange ? 10 : 9}
                    className="text-center py-6 text-slate-500 border border-slate-900 bg-white text-[10px]"
                  >
                    No staff records found for this period.
                  </td>
                </tr>
              ) : (
                sheet.rows.map((item, idx) => (
                  <tr
                    key={item.recordKey || `${item.employeeId}_${sheet.startIndex + idx}`}
                    className="print-row-fixed h-[5.5mm] border-b border-slate-800 text-[9.5px] leading-none bg-white"
                  >
                    <td className="px-1 border-r border-slate-800 text-center font-mono whitespace-nowrap overflow-hidden text-ellipsis">
                      {sheet.startIndex + idx + 1}
                    </td>
                    {isRange && (
                      <td className="px-1 border-r border-slate-800 text-center font-mono whitespace-nowrap overflow-hidden text-ellipsis">
                        {item.displayDate || item.date}
                      </td>
                    )}
                    <td className="px-1 border-r border-slate-800 font-mono font-semibold whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.employeeCode}
                    </td>
                    <td className="px-1.5 border-r border-slate-800 font-bold text-slate-950 whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.name}
                    </td>
                    <td className="px-1.5 border-r border-slate-800 text-slate-800 whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.designation}
                    </td>
                    <td className="px-1 border-r border-slate-800 text-center text-[8.5px] font-semibold text-slate-600 uppercase whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.type}
                    </td>
                    <td className="px-1 border-r border-slate-800 text-center font-mono font-semibold whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.inTime || '-'}
                    </td>
                    <td className="px-1 border-r border-slate-800 text-center font-mono font-semibold whitespace-nowrap overflow-hidden text-ellipsis">
                      {item.outTime || '-'}
                    </td>
                    <td className={`px-1 border-r border-slate-800 text-center font-semibold whitespace-nowrap overflow-hidden text-ellipsis ${isPreview ? 'text-purple-700' : ''}`}>
                      {item.leaveType || '-'}
                    </td>
                    <td className="px-1 text-center font-bold text-[8.5px] uppercase whitespace-nowrap overflow-hidden text-ellipsis">
                      <span
                        className={`print-status-bw ${
                          !isPreview
                            ? 'text-black'
                            : item.status === 'PRESENT'
                              ? 'text-emerald-700'
                              : item.status === 'LATE'
                                ? 'text-amber-700'
                                : item.status === 'UNDER_REVIEW'
                                  ? 'text-purple-700'
                                  : item.status === 'EXCUSED'
                                    ? 'text-sky-700'
                                    : 'text-rose-700'
                        }`}
                      >
                        {item.status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Bottom Anchor Area: Signature block pinned to exact bottom of final sheet */}
        {sheet.isLast ? (
          <div className="print-footer-anchor w-full mt-auto pt-10 shrink-0 break-inside-avoid">
            <div className="flex items-end justify-between text-center text-xs">
              <div className="w-44">
                <div className="border-t border-slate-900 pt-1 font-bold text-slate-950 text-[10.5px]">
                  Prepared By
                </div>
              </div>
              <div className="w-44">
                <div className="border-t border-slate-900 pt-1 font-bold text-slate-950 text-[10.5px]">
                  Checked By
                </div>
              </div>
              <div className="w-44">
                <div className="border-t border-slate-900 pt-1 font-bold text-slate-950 text-[10.5px]">
                  Approved By
                </div>
              </div>
            </div>
            <div className="mt-2 flex items-center justify-between text-[8.5px] text-slate-500 font-mono">
              <span>YWCA Nursery School, Pabna • Biometric Attendance System</span>
              <span>Page {sheet.pageNumber} of {totalPrintPages}</span>
            </div>
          </div>
        ) : (
          <div className="w-full mt-auto pt-1 shrink-0 flex items-center justify-between text-[8.5px] text-slate-500 font-mono">
            <span>YWCA Nursery School, Pabna • Continued on next page</span>
            <span>Page {sheet.pageNumber} of {totalPrintPages}</span>
          </div>
        )}
      </>
    );
  };

  return (
    <div className="space-y-6 print:space-y-0 print:m-0 print:p-0 print:w-full">
      {/* Top Controls */}
      <div className="no-print space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Fingerprint className="w-5 h-5 text-indigo-600" />
              Teachers & Staff Attendance Sheet
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              Daily staff biometric check-in & check-out logs with automated shift validation.
            </p>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              onClick={() => setShowPrintPreview(true)}
              disabled={report.length === 0}
              className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold shadow-sm transition-all disabled:opacity-40 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5 text-slate-500" />
              Print Staff Register
            </button>
          </div>
        </div>

        {/* Unified Filter & Duty Schedule Bar (Relocated Duty chips & Removed View Register per request) */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            {/* Left Side: Filter Controls */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              {/* From Date Calendar */}
              <div className="w-full sm:w-48 min-w-[170px]">
                <FlatpickrCalendar
                  mode="single"
                  value={fromDate}
                  onChange={handleFromDateChange}
                  placeholder="From Date"
                  prefix="From:"
                />
              </div>

              {/* To Date Calendar (Dates before From Date disabled) */}
              <div className="w-full sm:w-48 min-w-[170px]">
                <FlatpickrCalendar
                  mode="single"
                  value={toDate}
                  minDate={fromDate}
                  onChange={handleToDateChange}
                  placeholder="To Date"
                  prefix="To:"
                />
              </div>

              {/* Employee Type Filter (Custom Search/Filter Dropdown) */}
              <div className="w-full sm:w-72 min-w-[270px]">
                <CustomSelect
                  value={type}
                  onChange={(val) => setType(val as any)}
                  options={[
                    { value: '', label: 'All Employees (Teachers & Staff)' },
                    { value: 'TEACHER', label: 'Teachers Only' },
                    { value: 'STAFF', label: 'General Staff Only' },
                  ]}
                  placeholder="All Employees (Teachers & Staff)"
                />
              </div>
            </div>

            {/* Right Side: Duty Time Schedule Chips (Relocated to right side of filter card) */}
            <div className="flex flex-wrap items-center justify-center lg:justify-end gap-2 sm:gap-3 text-xs pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100 dark:border-slate-800">

              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                <span className="text-slate-400 font-medium">In-Time:</span>
                <span className="font-mono font-bold text-indigo-700 dark:text-indigo-400">08:30 AM</span>
              </div>

              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                <span className="text-slate-400 font-medium">Out-Time:</span>
                <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">02:00 PM</span>
              </div>

              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200/80 dark:border-amber-800 text-amber-800 dark:text-amber-300">
                <span className="text-amber-600 dark:text-amber-400 font-medium">Late Threshold:</span>
                <span className="font-mono font-bold">After 08:35 AM (5 min grace)</span>
              </div>

            </div>
          </div>
        </div>

        {/* Summary Badges Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-slate-400 block font-medium">
              {isRange ? 'Total Records' : 'Total Employees'}
            </span>
            <span className="text-xl font-bold text-slate-900 dark:text-white">{displaySummary.total}</span>
            {isRange && (
              <span className="block text-[10px] text-slate-400 mt-0.5 font-mono">
                {activeDaysCount} {activeDaysCount === 1 ? 'Day' : 'Days'} • {employeeCount} Staff
              </span>
            )}
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-emerald-600 block font-medium flex items-center gap-1">
              <UserCheck className="w-3.5 h-3.5" /> Present
            </span>
            <span className="text-xl font-bold text-emerald-700 dark:text-emerald-400">
              {displaySummary.present}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-amber-600 block font-medium flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" /> Late
            </span>
            <span className="text-xl font-bold text-amber-700 dark:text-amber-400">
              {displaySummary.late}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-purple-600 block font-medium flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5" /> Under Review
            </span>
            <span className="text-xl font-bold text-purple-700 dark:text-purple-400">
              {displaySummary.underReview || 0}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-rose-600 block font-medium flex items-center gap-1">
              <UserX className="w-3.5 h-3.5" /> Absent
            </span>
            <span className="text-xl font-bold text-rose-700 dark:text-rose-400">
              {displaySummary.absent}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
            <span className="text-[11px] text-indigo-600 block font-medium">Attendance Rate</span>
            <span className="text-xl font-bold text-indigo-700 dark:text-indigo-400">
              {displaySummary.total > 0
                ? Math.round(((displaySummary.present + displaySummary.late) / displaySummary.total) * 100)
                : 0}
              %
            </span>
          </div>
        </div>
      </div>

      {/* Screen View: Modern Clean Data Table */}
      <div className="print:hidden bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl overflow-hidden shadow-sm p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 mb-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              Staff Attendance Register
            </h2>
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
              {report.length} {report.length === 1 ? 'Record' : 'Records'}
            </span>
          </div>
          <div className="text-xs text-slate-500 font-medium">
            Showing logs for {displayDateText}
          </div>
        </div>

        <TableTopControls
          searchTerm={searchTerm}
          onSearchChange={setSearchTerm}
          pageSize={pageSize}
          onPageSizeChange={setPageSize}
          totalEntries={totalEntries}
          searchPlaceholder="Search staff name, code, date, designation, status, leave type..."
        />

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border border-slate-200 dark:border-slate-800">
            <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 font-bold border-b border-slate-200 dark:border-slate-800 uppercase tracking-wider">
              <tr>
                {isRange && (
                  <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800 whitespace-nowrap">Date</th>
                )}
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Code</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Staff Name</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Designation</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Type</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Status</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">In-Time</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Out-Time</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Leave Type</th>
                <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Phone</th>
                <th className="px-3 py-2.5 text-center">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-[14px]">
              {loading ? (
                <tr>
                  <td colSpan={isRange ? 11 : 10} className="text-center py-10 text-slate-400">
                    <RefreshCw className="w-4 h-4 animate-spin inline mr-2 text-indigo-600" />
                    Loading staff attendance...
                  </td>
                </tr>
              ) : paginatedReport.length === 0 ? (
                <tr>
                  <td colSpan={isRange ? 11 : 10} className="text-center py-10 text-slate-400">
                    {searchTerm ? 'No matching staff attendance records found.' : 'No staff records found for selected criteria.'}
                  </td>
                </tr>
              ) : (
                paginatedReport.map((item) => {
                  const statusInfo = ATTENDANCE_STATUS_LABELS[item.status] || {
                    label: item.status,
                    color: 'bg-slate-100 text-slate-600',
                  };
                  const isMissingTime = !item.inTime || item.inTime === '-' || !item.outTime || item.outTime === '-';
                  const isUnderReview = item.status === 'UNDER_REVIEW';

                  return (
                    <tr
                      key={item.recordKey || `${item.employeeId}_${item.date || 'single'}`}
                      className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors"
                    >
                      {isRange && (
                        <td className="px-3 py-2.5 font-mono text-xs font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap border-r border-slate-200 dark:border-slate-800">
                          {item.displayDate || item.date}
                        </td>
                      )}
                      <td className="px-3 py-2.5 font-mono font-medium text-indigo-600 dark:text-indigo-400 border-r border-slate-200 dark:border-slate-800">
                        {item.employeeCode}
                      </td>
                      <td className="px-3 py-2.5 font-semibold text-slate-800 dark:text-slate-200 border-r border-slate-200 dark:border-slate-800">
                        {item.name}
                      </td>
                      <td className="px-3 py-2.5 text-slate-600 dark:text-slate-400 border-r border-slate-200 dark:border-slate-800">
                        {item.designation}
                      </td>
                      <td className="px-3 py-2.5 text-slate-500 border-r border-slate-200 dark:border-slate-800">
                        {item.type}
                      </td>
                      <td className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">
                        <button
                          type="button"
                          onClick={() => openManualModal(item)}
                          title="Click to adjust status/time"
                          className={`inline-block px-2 py-0.5 rounded-md text-[10px] font-bold uppercase border cursor-pointer hover:opacity-80 transition-opacity ${statusInfo.color}`}
                        >
                          {statusInfo.label}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 font-mono border-r border-slate-200 dark:border-slate-800">
                        {item.inTime && item.inTime !== '-' ? (
                          <span className="text-slate-800 dark:text-slate-200">{item.inTime}</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openManualModal(item)}
                            title="Set In-Time manually"
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-indigo-600 text-xs cursor-pointer"
                          >
                            <span>-</span>
                            <Edit2 className="w-2.5 h-2.5 opacity-50" />
                          </button>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono border-r border-slate-200 dark:border-slate-800">
                        {item.outTime && item.outTime !== '-' ? (
                          <span className="text-slate-800 dark:text-slate-200">{item.outTime}</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openManualModal(item)}
                            title="Set Out-Time manually"
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-indigo-600 text-xs cursor-pointer"
                          >
                            <span>-</span>
                            <Edit2 className="w-2.5 h-2.5 opacity-50" />
                          </button>
                        )}
                      </td>
                      {/* Leave Type Column */}
                      <td className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">
                        {item.leaveType && item.leaveType !== '-' ? (
                          <span className="px-2 py-0.5 rounded-md bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 font-semibold text-[11px]">
                            {item.leaveType}
                          </span>
                        ) : (
                          <span className="text-slate-400 text-xs">-</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-400 border-r border-slate-200 dark:border-slate-800">
                        {item.phone}
                      </td>
                      {/* Action: Manual Punch / Adjust Time */}
                      <td className="px-3 py-2.5 text-center whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openManualModal(item)}
                          title="Adjust punch times / status"
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${isUnderReview || isMissingTime
                            ? 'bg-purple-50 hover:bg-purple-100 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300 dark:hover:bg-purple-900/60 border border-purple-200 dark:border-purple-800'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300'
                            }`}
                        >
                          <Clock className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                          <span>Manual</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <TablePagination
          currentPage={currentPage}
          totalPages={totalPages}
          totalEntries={totalEntries}
          startIndex={startIndex}
          endIndex={endIndex}
          onPageChange={setCurrentPage}
        />
      </div>

      {/* Manual Attendance Modal */}
      {mounted && manualModalOpen && selectedStaff && createPortal(
        <div className="fixed inset-0 z-[99999] bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Clock className="w-5 h-5 text-indigo-600" />
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">
                  Manual Attendance & Punch
                </h3>
              </div>
              <button
                onClick={() => setManualModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveManual} className="p-5 space-y-4">
              {/* Staff Details Banner */}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200/80 dark:border-slate-700/60 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-800 dark:text-slate-200">
                    {selectedStaff.name}
                  </span>
                  <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400">
                    {selectedStaff.employeeCode}
                  </span>
                </div>
                <div className="flex items-center justify-between text-slate-500 mt-1 text-[11px]">
                  <span>{selectedStaff.designation}</span>
                  <span>Date: {selectedStaff.displayDate || displayDateText}</span>
                </div>
              </div>

              {/* Quick Fill Button */}
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500 font-medium">Quick Preset:</span>
                <button
                  type="button"
                  onClick={() => {
                    setManualInTime('08:30 AM');
                    setManualOutTime('02:00 PM');
                    setManualStatus('PRESENT');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-[11px] transition-colors"
                >
                  Standard Full Day (08:30 AM - 02:00 PM)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                {/* In-Time */}
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Check-in Time
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      placeholder="e.g. 08:30 AM"
                      value={manualInTime}
                      onChange={(e) => setManualInTime(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-xs text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 mt-1">
                    <button
                      type="button"
                      onClick={() => setManualInTime('08:30 AM')}
                      className="text-[10px] text-indigo-600 hover:underline"
                    >
                      08:30 AM
                    </button>
                    <span className="text-slate-300 dark:text-slate-700">•</span>
                    <button
                      type="button"
                      onClick={() => setManualInTime('')}
                      className="text-[10px] text-slate-400 hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                {/* Out-Time */}
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Check-out Time
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      placeholder="e.g. 02:00 PM"
                      value={manualOutTime}
                      onChange={(e) => setManualOutTime(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-xs text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 mt-1">
                    <button
                      type="button"
                      onClick={() => setManualOutTime('02:00 PM')}
                      className="text-[10px] text-indigo-600 hover:underline"
                    >
                      02:00 PM
                    </button>
                    <span className="text-slate-300 dark:text-slate-700">•</span>
                    <button
                      type="button"
                      onClick={() => setManualOutTime('')}
                      className="text-[10px] text-slate-400 hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              </div>

              {/* Status Select */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Attendance Status
                </label>
                <CustomSelect
                  value={manualStatus}
                  onChange={(val) => setManualStatus(val)}
                  options={[
                    { value: 'PRESENT', label: 'PRESENT' },
                    { value: 'LATE', label: 'LATE (After 08:35 AM)' },
                    { value: 'UNDER_REVIEW', label: 'UNDER REVIEW (Missing punch)' },
                    { value: 'EXCUSED', label: 'EXCUSED (Approved Leave)' },
                    { value: 'ABSENT', label: 'ABSENT' },
                  ]}
                  placeholder="Select status..."
                />
              </div>

              {/* Remark */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Remark / Notes (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Approved manual adjustment / missed biometric scan"
                  value={manualRemark}
                  onChange={(e) => setManualRemark(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setManualModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingManual}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition-all flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingManual ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      Saving...
                    </>
                  ) : (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      Save Punch & Status
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Web View Print Preview Modal */}
      {mounted && showPrintPreview && createPortal(
        <div className="no-print fixed inset-0 z-[99999] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-5xl max-h-[94vh] flex flex-col shadow-2xl overflow-hidden">
            {/* Modal Bar */}
            <div className="flex items-center justify-between px-6 py-3.5 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700">
              <div className="flex items-center gap-2">
                <Printer className="w-4 h-4 text-indigo-600" />
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">
                  Staff Attendance Sheet - A4 Print Preview
                </h3>
                <span className="text-xs text-slate-500 font-mono">
                  ({filteredReport.length} {isRange ? 'records' : 'staff'} • {totalPrintPages} {totalPrintPages === 1 ? 'A4 page' : 'A4 pages'})
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowPrintPreview(false)}
                  className="px-3.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  onClick={handlePrint}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-md shadow-indigo-600/15 transition-all cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print Now (A4)
                </button>
              </div>
            </div>

            {/* Modal Body: Paginated A4 Sheets Preview */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-slate-200/70 dark:bg-slate-950/70 space-y-6">
              {printSheets.map((sheet) => (
                <div
                  key={`preview-sheet-${sheet.pageNumber}`}
                  className="mx-auto w-[210mm] max-w-full min-h-[297mm] bg-white text-slate-950 p-[10mm] rounded-lg shadow-lg border border-slate-300 text-xs font-sans flex flex-col box-border"
                >
                  {renderPrintSheetContent(sheet, true)}
                </div>
              ))}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Print View: Explicit Paginated A4 Sheets for window.print() */}
      <div className="hidden print:block w-full m-0 p-0 text-slate-950 bg-white">
        {printSheets.map((sheet) => (
          <section
            key={`print-sheet-${sheet.pageNumber}`}
            className={`print-sheet ${sheet.isLast ? 'print-sheet-last' : ''}`}
          >
            {renderPrintSheetContent(sheet, false)}
          </section>
        ))}
      </div>
    </div>
  );
}


