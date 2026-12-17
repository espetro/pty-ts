// Minimal ConPTY reference implementation straight from the MSDN sample.
// Exists to discriminate zig-shim bugs from environment defects: if this
// round-trips interactive cmd on the same runner where the zig shim fails,
// the defect is in the zig shim's FFI; if it fails identically, the runner
// environment is implicated.
#include <windows.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    HANDLE in_read = NULL, in_write = NULL, out_read = NULL, out_write = NULL;
    if (!CreatePipe(&in_read, &in_write, NULL, 0)) return 11;
    if (!CreatePipe(&out_read, &out_write, NULL, 0)) return 12;

    HPCON hpc = NULL;
    COORD size = { 80, 24 };
    HRESULT hr = CreatePseudoConsole(size, in_read, out_write, 0, &hpc);
    if (hr != S_OK) { printf("ref FAIL: CreatePseudoConsole hr %lx\n", hr); return 13; }

    SIZE_T attr_size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &attr_size);
    unsigned char* attr = (unsigned char*)malloc(attr_size);
    if (!InitializeProcThreadAttributeList((LPPROC_THREAD_ATTRIBUTE_LIST)attr, 1, 0, &attr_size)) return 14;
    if (!UpdateProcThreadAttribute((LPPROC_THREAD_ATTRIBUTE_LIST)attr, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, sizeof(HPCON), NULL, NULL)) return 15;

    STARTUPINFOEXW si;
    memset(&si, 0, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)attr;

    wchar_t cmdline[256];
    wcscpy(cmdline, L"cmd.exe");
    PROCESS_INFORMATION pi;
    BOOL created = CreateProcessW(NULL, cmdline, NULL, NULL, FALSE,
        EXTENDED_STARTUPINFO_PRESENT, NULL, L"C:\\Windows\\Temp",
        (STARTUPINFOW*)&si, &pi);
    DWORD create_err = GetLastError();
    DeleteProcThreadAttributeList((LPPROC_THREAD_ATTRIBUTE_LIST)attr);
    if (!created) { printf("ref FAIL: CreateProcess err %lu\n", create_err); return 16; }

    CloseHandle(in_read);
    CloseHandle(out_write);

    char buf[65536];
    size_t total = 0;
    int wrote = 0;
    for (int t = 0; t < 100; t++) {
        if (total > 0 && !wrote) {
            DWORD w = 0;
            WriteFile(in_write, "echo ref-smoke-ok\r", 18, &w, NULL);
            wrote = 1;
        }
        DWORD avail = 0;
        if (PeekNamedPipe(out_read, NULL, 0, NULL, &avail, NULL) && avail > 0) {
            DWORD got = 0;
            if (ReadFile(out_read, buf + total, (DWORD)(sizeof(buf) - total), &got, NULL))
                total += got;
        }
        if (strstr(buf, "ref-smoke-ok")) break;
        Sleep(50);
    }
    printf("ref: read %zu bytes, echo %s\n", total, strstr(buf, "ref-smoke-ok") ? "FOUND" : "missing");
    DWORD code = 999;
    WaitForSingleObject(pi.hProcess, 0);
    GetExitCodeProcess(pi.hProcess, &code);
    printf("ref: child exit code now %lu\n", code);
    ClosePseudoConsole(hpc);
    return strstr(buf, "ref-smoke-ok") ? 0 : 1;
}
