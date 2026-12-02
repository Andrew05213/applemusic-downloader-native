/* A harmless dynamically linked x86-64 executable for the guest's original
   Android loader and libc. It returns success after writing a fixed literal. */
.global _start
.text
_start:
    mov $1, %edi
    lea message(%rip), %rsi
    mov $18, %edx
    call write@PLT
    cmp $18, %rax
    setne %dil
    movzbl %dil, %edi
    call _exit@PLT
.section .rodata
message: .ascii "android-loader-ok\n"
.section .note.GNU-stack,"",@progbits
