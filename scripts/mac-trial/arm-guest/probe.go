// Standalone, account-free ELF used to test the guest architecture translator.
package main

import "runtime"

func main() { println("guest-elf:" + runtime.GOARCH) }
