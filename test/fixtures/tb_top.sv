module counter (
    input  logic       clk,
    input  logic       reset_n,
    output logic [7:0] count
);
  task automatic increment(input logic [7:0] step);
    count <= count + step;           // line 7 — set BP here for nested call test
  endtask

  always @(posedge clk) begin
    if (!reset_n)
      count <= 8'h00;
    else
      increment(8'h01);             // line 14 — calls into task
  end
endmodule

module tb_top;
  logic clk;
  logic [7:0] counter;
  logic reset_n;

  counter u_counter (
    .clk(clk),
    .reset_n(reset_n),
    .count(counter)
  );

  initial begin
    clk = 0;
    forever #5 clk = ~clk;
  end

  initial begin
    reset_n = 0;
    #20 reset_n = 1;
    #100;
    $display("Counter = %0d", counter);  // line 36
    $finish;
  end
endmodule
